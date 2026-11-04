#pragma once

#include <stdbool.h>
#include <stdint.h>

/* Outputs are in tenths of a degree Celsius and tenths of a percent RH.
 * Invalid frames leave both outputs unchanged. */
bool am2301_decode(const uint8_t frame[5], int16_t *temperature_tenths,
                   uint16_t *humidity_tenths);
