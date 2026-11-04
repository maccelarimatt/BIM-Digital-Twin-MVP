#include "am2301_decode.h"

bool am2301_decode(const uint8_t frame[5], int16_t *temperature_tenths,
                   uint16_t *humidity_tenths)
{
    const uint8_t checksum = (uint8_t)(frame[0] + frame[1] + frame[2] + frame[3]);
    if (checksum != frame[4]) {
        return false;
    }
    const uint16_t humidity = ((uint16_t)frame[0] << 8) | frame[1];
    int16_t temperature = ((uint16_t)(frame[2] & 0x7f) << 8) | frame[3];
    if (frame[2] & 0x80) {
        temperature = -temperature;
    }
    if (humidity > 1000 || temperature < -400 || temperature > 800) {
        return false;
    }
    *temperature_tenths = temperature;
    *humidity_tenths = humidity;
    return true;
}
