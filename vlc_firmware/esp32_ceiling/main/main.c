/* Ceiling ESP: six LED transmitters and the AM2301, over MQTT.
 *
 * Publishes (topic prefix lns/ceiling/<id>/, see vlc_firmware/PROTOCOL.md):
 *   leds  retained, after every command and on connecting:
 *         {"leds":[{"gpio":9,"hz":1},...],"ack":<id or null>,"error":<text or null>}
 *   env   every 2.5 s: {"status":"ok","temperature_c":23.4,"humidity_percent":55.5}
 * Accepts on set:
 *   {"hz":80}            every LED
 *   {"gpio":9,"hz":80}   one LED
 *   with an optional "id" (unsigned 32-bit), echoed as "ack" in the reply.
 *
 * Frequencies are whole hertz from 1 to 1000 at 50% duty, held in RAM, and
 * reset to 1 Hz on boot. */

#include <stdio.h>
#include <string.h>

#include "cJSON.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "am2301.h"
#include "ceiling_leds.h"
#include "lns_link.h"

#define AM2301_GPIO 8
#define AM2301_INTERVAL_MS 2500

static const uint32_t s_gpios[LED_COUNT] = {CEILING_LED_GPIOS};

static void publish_leds(const cJSON *ack, const char *error)
{
    char buffer[384];
    int length = snprintf(buffer, sizeof(buffer), "{\"leds\":[");
    for (size_t index = 0; index < LED_COUNT; ++index) {
        length += snprintf(buffer + length, sizeof(buffer) - length,
                           "%s{\"gpio\":%lu,\"hz\":%lu}", index ? "," : "",
                           (unsigned long)s_gpios[index],
                           (unsigned long)ceiling_leds_frequency(s_gpios[index]));
    }
    if (cJSON_IsNumber(ack)) {
        length += snprintf(buffer + length, sizeof(buffer) - length, "],\"ack\":%.0f", ack->valuedouble);
    } else {
        length += snprintf(buffer + length, sizeof(buffer) - length, "],\"ack\":null");
    }
    if (error != NULL) {
        length += snprintf(buffer + length, sizeof(buffer) - length, ",\"error\":\"%s\"}", error);
    } else {
        length += snprintf(buffer + length, sizeof(buffer) - length, ",\"error\":null}");
    }
    lns_link_publish("leds", buffer, length, 1, true);
}

static const char *apply(const cJSON *command)
{
    const cJSON *hz = cJSON_GetObjectItemCaseSensitive(command, "hz");
    const cJSON *gpio = cJSON_GetObjectItemCaseSensitive(command, "gpio");
    if (!cJSON_IsNumber(hz) || hz->valuedouble != (double)(int)hz->valuedouble
            || hz->valueint < 1 || hz->valueint > 1000) {
        return "hz must be a whole number from 1 to 1000";
    }
    if (gpio == NULL) {
        for (size_t index = 0; index < LED_COUNT; ++index) {
            if (ceiling_leds_set_frequency(s_gpios[index], hz->valueint) != ESP_OK) {
                return "an LED output could not be set";
            }
        }
        return NULL;
    }
    if (!cJSON_IsNumber(gpio)) return "gpio must be a number";
    const esp_err_t status = ceiling_leds_set_frequency(gpio->valueint, hz->valueint);
    if (status == ESP_ERR_INVALID_ARG) return "no LED on that gpio";
    return status == ESP_OK ? NULL : "the LED output could not be set";
}

static void on_message(const char *leaf, const char *data, int length)
{
    if (strcmp(leaf, "set") != 0) return;
    cJSON *command = cJSON_ParseWithLength(data, length);
    if (!cJSON_IsObject(command)) {
        cJSON_Delete(command);
        publish_leds(NULL, "the command is not a JSON object");
        return;
    }
    const char *error = apply(command);
    publish_leds(cJSON_GetObjectItemCaseSensitive(command, "id"), error);
    printf("LNS_SET %.*s -> %s\n", length, data, error ? error : "ok");
    cJSON_Delete(command);
}

static void on_connected(void)
{
    publish_leds(NULL, NULL);
}

static int info_fields(char *buffer, size_t size)
{
    return snprintf(buffer, size, "\"led_gpios\":[9,10,11,12,13,14],\"am2301_gpio\":%d",
                    AM2301_GPIO);
}

static void sensor_task(void *context)
{
    (void)context;
    TickType_t last_read = xTaskGetTickCount();
    for (;;) {
        /* Also provides the sensor's initial power-up settling time. */
        vTaskDelayUntil(&last_read, pdMS_TO_TICKS(AM2301_INTERVAL_MS));
        int16_t temperature = 0;
        uint16_t humidity = 0;
        const esp_err_t status = am2301_read(AM2301_GPIO, &temperature, &humidity);
        char buffer[128];
        int length;
        if (status == ESP_OK) {
            length = snprintf(buffer, sizeof(buffer),
                              "{\"status\":\"ok\",\"temperature_c\":%.1f,\"humidity_percent\":%.1f}",
                              temperature / 10.0, humidity / 10.0);
        } else {
            length = snprintf(buffer, sizeof(buffer),
                              "{\"status\":\"%s\",\"temperature_c\":null,\"humidity_percent\":null}",
                              status == ESP_ERR_TIMEOUT ? "timeout" : "invalid_reading");
        }
        lns_link_publish("env", buffer, length, 0, false);
    }
}

void app_main(void)
{
    ESP_ERROR_CHECK(ceiling_leds_start());
    ESP_ERROR_CHECK(am2301_init(AM2301_GPIO));
    printf("LNS_CEILING_READY led_gpios=9,10,11,12,13,14 am2301_gpio=8\n");
    /* Keep the sensor's timing critical section off the LED interrupt core. */
    ESP_ERROR_CHECK(xTaskCreatePinnedToCore(sensor_task, "am2301", 4096,
                                           NULL, 5, NULL, 1) == pdPASS ?
                        ESP_OK : ESP_ERR_NO_MEM);
    const lns_link_config_t link = {
        .role = "ceiling", .subscribe_leaf = "set",
        .on_message = on_message, .on_connected = on_connected,
        .info_fields = info_fields,
    };
    ESP_ERROR_CHECK(lns_link_start(&link));
}
