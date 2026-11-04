#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#include "driver/gpio.h"
#include "driver/gptimer.h"
#include "esp_attr.h"
#include "freertos/FreeRTOS.h"
#include "ceiling_leds.h"

#define TIMER_RESOLUTION_HZ 1000000
#define LED_HALF_PERIOD_US 500000

static const DRAM_ATTR gpio_num_t s_led_pins[LED_COUNT] = {CEILING_LED_GPIOS};
static gptimer_handle_t s_timer;
static portMUX_TYPE s_lock = portMUX_INITIALIZER_UNLOCKED;
static uint32_t s_levels[LED_COUNT];
static uint32_t s_frequencies[LED_COUNT];
static uint32_t s_half_periods[LED_COUNT];
static uint64_t s_next_edges[LED_COUNT];

static esp_err_t IRAM_ATTR schedule_alarm(void)
{
    uint64_t next = s_next_edges[0];
    for (size_t index = 1; index < LED_COUNT; ++index) {
        if (s_next_edges[index] < next) next = s_next_edges[index];
    }
    const gptimer_alarm_config_t alarm = {
        .alarm_count = next, .reload_count = 0,
        .flags.auto_reload_on_alarm = false,
    };
    return gptimer_set_alarm_action(s_timer, &alarm);
}

uint32_t ceiling_leds_frequency(uint32_t gpio)
{
    for (size_t index = 0; index < LED_COUNT; ++index) {
        if ((uint32_t)s_led_pins[index] == gpio) return s_frequencies[index];
    }
    return 0;
}

esp_err_t ceiling_leds_set_frequency(uint32_t gpio, uint32_t frequency_hz)
{
    if (frequency_hz < 1 || frequency_hz > 1000) return ESP_ERR_INVALID_ARG;
    size_t index = 0;
    while (index < LED_COUNT && (uint32_t)s_led_pins[index] != gpio) ++index;
    if (index == LED_COUNT) return ESP_ERR_INVALID_ARG;
    if (s_timer == NULL) return ESP_ERR_INVALID_STATE;
    portENTER_CRITICAL(&s_lock);
    uint64_t now = 0;
    esp_err_t status = gptimer_get_raw_count(s_timer, &now);
    if (status == ESP_OK) {
        const uint32_t previous_period = s_half_periods[index];
        const uint64_t previous_edge = s_next_edges[index];
        const uint32_t previous_level = s_levels[index];
        s_half_periods[index] = (TIMER_RESOLUTION_HZ / 2 + frequency_hz / 2) / frequency_hz;
        /* Anchor every output to the timer epoch, rather than command arrival.
           Staggered writes of the same frequency then share levels and edges. */
        const uint64_t elapsed_edges = now / s_half_periods[index];
        s_next_edges[index] = (elapsed_edges + 1) * s_half_periods[index];
        s_levels[index] = (uint32_t)(elapsed_edges & 1);
        status = schedule_alarm();
        if (status == ESP_OK) status = gpio_set_level(s_led_pins[index], s_levels[index]);
        if (status == ESP_OK) {
            s_frequencies[index] = frequency_hz;
        } else {
            s_half_periods[index] = previous_period;
            s_next_edges[index] = previous_edge;
            s_levels[index] = previous_level;
            schedule_alarm();
        }
    }
    portEXIT_CRITICAL(&s_lock);
    return status;
}

static bool IRAM_ATTR toggle_leds(gptimer_handle_t timer,
                                 const gptimer_alarm_event_data_t *event,
                                 void *context)
{
    (void)timer;
    (void)context;
    portENTER_CRITICAL_ISR(&s_lock);
    for (size_t index = 0; index < LED_COUNT; ++index) {
        if (s_next_edges[index] <= event->count_value) {
            /* Advance missed edges without producing a burst after an IRQ delay. */
            const uint64_t edges = (event->count_value - s_next_edges[index]) /
                                    s_half_periods[index] + 1;
            s_next_edges[index] += edges * s_half_periods[index];
            s_levels[index] ^= (uint32_t)(edges & 1);
            gpio_set_level(s_led_pins[index], s_levels[index]);
        }
    }
    schedule_alarm();
    portEXIT_CRITICAL_ISR(&s_lock);
    return false;
}

esp_err_t ceiling_leds_start(void)
{
    uint64_t mask = 0;
    for (size_t index = 0; index < LED_COUNT; ++index) {
        mask |= UINT64_C(1) << s_led_pins[index];
        s_levels[index] = 0;
        s_frequencies[index] = 1;
        s_half_periods[index] = LED_HALF_PERIOD_US;
        s_next_edges[index] = LED_HALF_PERIOD_US;
    }
    const gpio_config_t gpio_configure = {
        .pin_bit_mask = mask,
        .mode = GPIO_MODE_OUTPUT,
        .pull_up_en = GPIO_PULLUP_DISABLE,
        .pull_down_en = GPIO_PULLDOWN_DISABLE,
        .intr_type = GPIO_INTR_DISABLE,
    };
    esp_err_t status = gpio_config(&gpio_configure);
    if (status != ESP_OK) {
        return status;
    }
    for (size_t index = 0; index < LED_COUNT; ++index) {
        gpio_set_level(s_led_pins[index], 0);
    }
    const gptimer_config_t timer_config = {
        .clk_src = GPTIMER_CLK_SRC_DEFAULT,
        .direction = GPTIMER_COUNT_UP,
        .resolution_hz = TIMER_RESOLUTION_HZ,
    };
    status = gptimer_new_timer(&timer_config, &s_timer);
    if (status != ESP_OK) {
        return status;
    }
    const gptimer_event_callbacks_t callbacks = {.on_alarm = toggle_leds};
    status = gptimer_register_event_callbacks(s_timer, &callbacks, NULL);
    if (status != ESP_OK) {
        return status;
    }
    status = schedule_alarm();
    if (status != ESP_OK) {
        return status;
    }
    status = gptimer_enable(s_timer);
    return status == ESP_OK ? gptimer_start(s_timer) : status;
}
