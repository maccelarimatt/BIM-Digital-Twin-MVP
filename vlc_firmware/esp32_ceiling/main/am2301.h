#pragma once

#include <stdint.h>

#include "driver/gpio.h"
#include "esp_err.h"

esp_err_t am2301_init(gpio_num_t pin);
esp_err_t am2301_read(gpio_num_t pin, int16_t *temperature_tenths,
                     uint16_t *humidity_tenths);
