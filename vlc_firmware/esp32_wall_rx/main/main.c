/* Wall receiver: two BPW34/MCP601 photodiodes, streamed over MQTT.
 *
 * Both inputs are on ADC1, so the ADC's continuous (DMA) mode samples them
 * on its own hardware clock, unaffected by Wi-Fi (ADC2 is shared with the
 * radio, which is why the old RIGHT input on GPIO 15 lost samples). Every
 * 100 ms a block of LEFT/RIGHT pairs, already calibrated to millivolts, is
 * published to lns/rx/<id>/wave in the binary layout of wave_block_t and
 * vlc_firmware/PROTOCOL.md.
 *
 * Sample times are implicit: sample n of the stream was taken at n / rate
 * seconds after sampling started, so a block carries only the index of its
 * first sample. If the ADC buffer overflows (the board was too busy), the
 * partial block is discarded and the index skips the lost time, which the
 * Pi sees as a gap. A block that cannot be sent is dropped, never
 * delayed, so acquisition timing does not depend on the network. */

#include <stddef.h>
#include <stdio.h>
#include <string.h>

#include "esp_adc/adc_cali.h"
#include "esp_adc/adc_cali_scheme.h"
#include "esp_adc/adc_continuous.h"
#include "esp_check.h"
#include "esp_log.h"
#include "esp_random.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/queue.h"
#include "freertos/task.h"
#include "sdkconfig.h"
#include "lns_link.h"

#define RATE_HZ CONFIG_LNS_RX_SAMPLE_RATE_HZ
#define BLOCK_SAMPLES (RATE_HZ / 10)
#define BLOCK_COUNT 8
#define INVALID_MV 0xFFFF
#define FRAME_BYTES 256
#define FLAG_ADC_OVERFLOW 1u

typedef struct {
    uint8_t version;          /* 1 */
    uint8_t channels;         /* 2: LEFT, RIGHT interleaved */
    uint16_t samples;         /* per channel in this block */
    uint32_t rate_hz;         /* per channel */
    uint32_t boot_id;         /* random per boot */
    uint32_t flags;           /* FLAG_ADC_OVERFLOW: samples lost just before this block */
    uint64_t first_index;     /* stream index of the first sample */
    uint16_t mv[BLOCK_SAMPLES * 2];
} wave_block_t;

_Static_assert(offsetof(wave_block_t, mv) == 24, "wave header must be 24 bytes");

static const char *TAG = "wall_rx";

static adc_continuous_handle_t s_adc;
static adc_cali_handle_t s_cali[2];
static adc_channel_t s_channels[2];
static wave_block_t s_blocks[BLOCK_COUNT];
static QueueHandle_t s_free, s_full;
static uint32_t s_boot_id;
static volatile bool s_overflow;
static volatile uint32_t s_sent, s_dropped, s_overflows;

static bool IRAM_ATTR on_overflow(adc_continuous_handle_t handle,
                                  const adc_continuous_evt_data_t *event, void *context)
{
    (void)handle;
    (void)event;
    (void)context;
    s_overflow = true;
    return false;
}

static int info_fields(char *buffer, size_t size)
{
    return snprintf(buffer, size,
        "\"sample_rate_hz\":%d,\"block_samples\":%d,\"pins\":{\"left\":%d,\"right\":%d},"
        "\"sent_blocks\":%lu,\"dropped_blocks\":%lu,\"adc_overflows\":%lu",
        RATE_HZ, BLOCK_SAMPLES, CONFIG_LNS_RX_LEFT_GPIO, CONFIG_LNS_RX_RIGHT_GPIO,
        (unsigned long)s_sent, (unsigned long)s_dropped, (unsigned long)s_overflows);
}

static void sender_task(void *context)
{
    (void)context;
    wave_block_t *block;
    for (;;) {
        xQueueReceive(s_full, &block, portMAX_DELAY);
        const int length = offsetof(wave_block_t, mv) + block->samples * 2 * sizeof(uint16_t);
        if (lns_link_publish("wave", block, length, 0, false)) {
            ++s_sent;
        } else {
            ++s_dropped;
        }
        xQueueSend(s_free, &block, 0);
    }
}

static esp_err_t start_adc(void)
{
    const int gpios[2] = {CONFIG_LNS_RX_LEFT_GPIO, CONFIG_LNS_RX_RIGHT_GPIO};
    adc_digi_pattern_config_t pattern[2] = {0};
    for (int side = 0; side < 2; ++side) {
        adc_unit_t unit;
        ESP_RETURN_ON_ERROR(adc_continuous_io_to_channel(gpios[side], &unit, &s_channels[side]),
                            TAG, "GPIO %d is not an ADC pin", gpios[side]);
        if (unit != ADC_UNIT_1) {
            ESP_LOGE(TAG, "GPIO %d is on ADC2; use GPIO 1-10 (ADC1)", gpios[side]);
            return ESP_ERR_INVALID_ARG;
        }
        pattern[side] = (adc_digi_pattern_config_t){
            .atten = ADC_ATTEN_DB_12, .channel = s_channels[side],
            .unit = ADC_UNIT_1, .bit_width = SOC_ADC_DIGI_MAX_BITWIDTH,
        };
        const adc_cali_curve_fitting_config_t calibration = {
            .unit_id = ADC_UNIT_1, .chan = s_channels[side],
            .atten = ADC_ATTEN_DB_12, .bitwidth = ADC_BITWIDTH_12,
        };
        if (adc_cali_create_scheme_curve_fitting(&calibration, &s_cali[side]) != ESP_OK) {
            ESP_LOGW(TAG, "no ADC calibration for GPIO %d; its samples are sent as invalid",
                     gpios[side]);
            s_cali[side] = NULL;
        }
    }
    const adc_continuous_handle_cfg_t handle = {
        .max_store_buf_size = 8192, .conv_frame_size = FRAME_BYTES,
        .flags.flush_pool = true,
    };
    ESP_RETURN_ON_ERROR(adc_continuous_new_handle(&handle, &s_adc), TAG, "ADC handle");
    const adc_continuous_config_t config = {
        .pattern_num = 2, .adc_pattern = pattern,
        .sample_freq_hz = RATE_HZ * 2,
        .conv_mode = ADC_CONV_SINGLE_UNIT_1,
        .format = ADC_DIGI_OUTPUT_FORMAT_TYPE2,
    };
    ESP_RETURN_ON_ERROR(adc_continuous_config(s_adc, &config), TAG, "ADC config");
    const adc_continuous_evt_cbs_t callbacks = {.on_pool_ovf = on_overflow};
    ESP_RETURN_ON_ERROR(adc_continuous_register_event_callbacks(s_adc, &callbacks, NULL),
                        TAG, "ADC callbacks");
    return adc_continuous_start(s_adc);
}

static uint16_t millivolts(int side, uint32_t raw)
{
    int mv = 0;
    if (s_cali[side] == NULL || adc_cali_raw_to_voltage(s_cali[side], raw, &mv) != ESP_OK
            || mv < 0 || mv >= INVALID_MV) {
        return INVALID_MV;
    }
    return (uint16_t)mv;
}

static wave_block_t *s_block;      /* being filled, owned by sample_task */
static uint64_t s_index;           /* stream index of the next sample */
static uint32_t s_flags;           /* for the next block */

static void push(uint16_t left, uint16_t right)
{
    if (s_block == NULL) {
        if (xQueueReceive(s_free, &s_block, 0) != pdTRUE) {
            /* Every block is waiting to be sent: drop the oldest, or wait
             * for the one being sent. */
            if (xQueueReceive(s_full, &s_block, 0) == pdTRUE) {
                ++s_dropped;
            } else {
                xQueueReceive(s_free, &s_block, portMAX_DELAY);
            }
        }
        *s_block = (wave_block_t){
            .version = 1, .channels = 2, .rate_hz = RATE_HZ,
            .boot_id = s_boot_id, .flags = s_flags, .first_index = s_index,
        };
        s_flags = 0;
    }
    s_block->mv[s_block->samples * 2] = left;
    s_block->mv[s_block->samples * 2 + 1] = right;
    ++s_index;
    if (++s_block->samples == BLOCK_SAMPLES) {
        xQueueSend(s_full, &s_block, 0);
        s_block = NULL;
    }
}

static void sample_task(void *context)
{
    (void)context;
    static uint8_t frame[FRAME_BYTES];
    int64_t last_read_us = esp_timer_get_time();
    uint16_t left = INVALID_MV;
    bool have_left = false;

    for (;;) {
        uint32_t length = 0;
        if (adc_continuous_read(s_adc, frame, sizeof(frame), &length, 1000) != ESP_OK) {
            continue;
        }
        const int64_t now_us = esp_timer_get_time();
        if (s_overflow) {
            /* The ADC's buffer filled and was flushed: skip the index over
             * the time since the last read, so the Pi sees a gap of about
             * the right length rather than joined-up samples. */
            s_overflow = false;
            ++s_overflows;
            s_flags |= FLAG_ADC_OVERFLOW;
            s_index += (uint64_t)(now_us - last_read_us) * RATE_HZ / 1000000;
            if (s_block != NULL) {
                xQueueSend(s_free, &s_block, 0);
                s_block = NULL;
            }
            have_left = false;
        }
        last_read_us = now_us;
        /* The pattern alternates LEFT, RIGHT; a lost conversion leaves a
         * pair with one side invalid rather than shifting the stream. */
        for (uint32_t offset = 0; offset + SOC_ADC_DIGI_RESULT_BYTES <= length;
                offset += SOC_ADC_DIGI_RESULT_BYTES) {
            const adc_digi_output_data_t *result = (const void *)&frame[offset];
            if (result->type2.channel == s_channels[0]) {
                if (have_left) push(left, INVALID_MV);
                left = millivolts(0, result->type2.data);
                have_left = true;
            } else if (result->type2.channel == s_channels[1]) {
                push(have_left ? left : INVALID_MV, millivolts(1, result->type2.data));
                have_left = false;
            }
        }
    }
}

void app_main(void)
{
    s_boot_id = esp_random();
    s_free = xQueueCreate(BLOCK_COUNT, sizeof(wave_block_t *));
    s_full = xQueueCreate(BLOCK_COUNT, sizeof(wave_block_t *));
    for (int index = 0; index < BLOCK_COUNT; ++index) {
        wave_block_t *block = &s_blocks[index];
        xQueueSend(s_free, &block, 0);
    }
    printf("LNS_RX_READY left_gpio=%d right_gpio=%d rate_hz=%d\n",
           CONFIG_LNS_RX_LEFT_GPIO, CONFIG_LNS_RX_RIGHT_GPIO, RATE_HZ);
    const lns_link_config_t link = {.role = "rx", .info_fields = info_fields};
    ESP_ERROR_CHECK(lns_link_start(&link));
    ESP_ERROR_CHECK(start_adc());
    /* Sampling on core 1, away from the Wi-Fi and MQTT tasks on core 0. */
    xTaskCreatePinnedToCore(sample_task, "rx_sample", 4096, NULL, 10, NULL, 1);
    xTaskCreatePinnedToCore(sender_task, "rx_send", 4096, NULL, 5, NULL, 0);
}
