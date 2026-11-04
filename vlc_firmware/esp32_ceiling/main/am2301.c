#include <stdbool.h>

#include "esp_rom_sys.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "am2301.h"
#include "am2301_decode.h"

#define START_LOW_US 1000
#define EDGE_TIMEOUT_US 150
#define ONE_BIT_THRESHOLD_US 50

static portMUX_TYPE s_sensor_lock = portMUX_INITIALIZER_UNLOCKED;

static bool wait_for_level(gpio_num_t pin, int level)
{
    const int64_t deadline = esp_timer_get_time() + EDGE_TIMEOUT_US;
    while (gpio_get_level(pin) != level) {
        if (esp_timer_get_time() >= deadline) {
            return false;
        }
    }
    return true;
}

esp_err_t am2301_init(gpio_num_t pin)
{
    const gpio_config_t config = {
        .pin_bit_mask = UINT64_C(1) << pin,
        .mode = GPIO_MODE_INPUT_OUTPUT_OD,
        .pull_up_en = GPIO_PULLUP_ENABLE,
        .pull_down_en = GPIO_PULLDOWN_DISABLE,
        .intr_type = GPIO_INTR_DISABLE,
    };
    esp_err_t status = gpio_config(&config);
    return status == ESP_OK ? gpio_set_level(pin, 1) : status;
}

esp_err_t am2301_read(gpio_num_t pin, int16_t *temperature_tenths,
                     uint16_t *humidity_tenths)
{
    uint8_t frame[5] = {0};
    gpio_set_level(pin, 0);
    esp_rom_delay_us(START_LOW_US);

    /* Acquisition runs on core 1. The LED timer interrupt remains on core 0.
     * Open-drain high releases the bus for the sensor's response. */
    portENTER_CRITICAL(&s_sensor_lock);
    gpio_set_level(pin, 1);
    bool received = wait_for_level(pin, 0) && wait_for_level(pin, 1) &&
                    wait_for_level(pin, 0);
    for (unsigned bit = 0; received && bit < 40; ++bit) {
        received = wait_for_level(pin, 1);
        if (!received) {
            break;
        }
        const int64_t started = esp_timer_get_time();
        received = wait_for_level(pin, 0);
        if (received && esp_timer_get_time() - started > ONE_BIT_THRESHOLD_US) {
            frame[bit / 8] |= 1U << (7 - bit % 8);
        }
    }
    portEXIT_CRITICAL(&s_sensor_lock);

    if (!received) {
        return ESP_ERR_TIMEOUT;
    }
    return am2301_decode(frame, temperature_tenths, humidity_tenths) ?
               ESP_OK : ESP_ERR_INVALID_RESPONSE;
}
