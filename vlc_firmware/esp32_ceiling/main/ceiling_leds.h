#pragma once

#include "esp_err.h"
#include <stdint.h>

/* Six LED drivers on six adjacent header pins, all clear of the ESP32-S3
 * strapping pins (3, 45, 46). */
#define CEILING_LED_GPIOS 9, 10, 11, 12, 13, 14
#define LED_COUNT 6

esp_err_t ceiling_leds_start(void);
esp_err_t ceiling_leds_set_frequency(uint32_t gpio, uint32_t frequency_hz);
uint32_t ceiling_leds_frequency(uint32_t gpio);
