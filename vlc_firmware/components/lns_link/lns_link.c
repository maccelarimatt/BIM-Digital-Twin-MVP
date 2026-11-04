#include <stdio.h>
#include <string.h>

#include "esp_app_desc.h"
#include "esp_event.h"
#include "esp_log.h"
#include "esp_mac.h"
#include "esp_netif.h"
#include "esp_system.h"
#include "esp_timer.h"
#include "esp_wifi.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "mqtt_client.h"
#include "nvs_flash.h"
#include "sdkconfig.h"
#include "lns_link.h"

#define INFO_INTERVAL_MS 10000
#define OFFLINE_RESTART_US (120LL * 1000 * 1000)

static const char *TAG = "lns_link";

static lns_link_config_t s_config;
static esp_mqtt_client_handle_t s_client;
static esp_netif_t *s_netif;
static char s_id[13];
static char s_prefix[40];         /* lns/<role>/<id>/ */
static volatile bool s_connected;
static volatile int64_t s_last_connected_us;

const char *lns_link_id(void) { return s_id; }
bool lns_link_connected(void) { return s_connected; }

static void topic(char *buffer, size_t size, const char *leaf)
{
    snprintf(buffer, size, "%s%s", s_prefix, leaf);
}

bool lns_link_publish(const char *leaf, const void *data, int length, int qos, bool retain)
{
    if (!s_connected) return false;
    char name[64];
    topic(name, sizeof(name), leaf);
    return esp_mqtt_client_publish(s_client, name, data, length, qos, retain) >= 0;
}

static void publish_info(void)
{
    char buffer[512];
    wifi_ap_record_t ap = {0};
    const int rssi = esp_wifi_sta_get_ap_info(&ap) == ESP_OK ? ap.rssi : 0;
    esp_netif_ip_info_t ip = {0};
    esp_netif_get_ip_info(s_netif, &ip);
    int length = snprintf(buffer, sizeof(buffer),
        "{\"role\":\"%s\",\"id\":\"%s\",\"firmware\":\"%s\",\"ip\":\"" IPSTR "\","
        "\"rssi_dbm\":%d,\"uptime_s\":%lld,\"free_heap\":%lu",
        s_config.role, s_id, esp_app_get_description()->version, IP2STR(&ip.ip),
        rssi, esp_timer_get_time() / 1000000, (unsigned long)esp_get_free_heap_size());
    if (s_config.info_fields != NULL && length < (int)sizeof(buffer) - 2) {
        buffer[length++] = ',';
        length += s_config.info_fields(buffer + length, sizeof(buffer) - length - 1);
        if (buffer[length - 1] == ',') --length;   /* nothing was appended */
    }
    if (length >= (int)sizeof(buffer) - 1) length = sizeof(buffer) - 2;
    buffer[length++] = '}';
    lns_link_publish("info", buffer, length, 1, true);
}

static void on_mqtt(void *context, esp_event_base_t base, int32_t id, void *data)
{
    (void)context;
    (void)base;
    esp_mqtt_event_handle_t event = data;
    char name[64];
    switch ((esp_mqtt_event_id_t)id) {
    case MQTT_EVENT_CONNECTED:
        s_connected = true;
        s_last_connected_us = esp_timer_get_time();
        ESP_LOGI(TAG, "broker connected; publishing to %s", s_prefix);
        topic(name, sizeof(name), "status");
        esp_mqtt_client_publish(s_client, name, "online", 0, 1, true);
        if (s_config.subscribe_leaf != NULL) {
            topic(name, sizeof(name), s_config.subscribe_leaf);
            esp_mqtt_client_subscribe(s_client, name, 1);
        }
        publish_info();
        if (s_config.on_connected != NULL) s_config.on_connected();
        break;
    case MQTT_EVENT_DISCONNECTED:
        if (s_connected) ESP_LOGW(TAG, "broker disconnected");
        s_connected = false;
        s_last_connected_us = esp_timer_get_time();
        break;
    case MQTT_EVENT_DATA: {
        /* Commands are small; a fragmented message is not a command. */
        const size_t prefix = strlen(s_prefix);
        if (s_config.on_message == NULL || event->current_data_offset != 0
                || event->data_len != event->total_data_len
                || event->topic_len <= (int)prefix || event->topic_len >= (int)sizeof(name)
                || strncmp(event->topic, s_prefix, prefix) != 0) {
            break;
        }
        memcpy(name, event->topic + prefix, event->topic_len - prefix);
        name[event->topic_len - prefix] = '\0';
        s_config.on_message(name, event->data, event->data_len);
        break;
    }
    default:
        break;
    }
}

static void on_wifi(void *context, esp_event_base_t base, int32_t id, void *data)
{
    (void)context;
    if (base == WIFI_EVENT && id == WIFI_EVENT_STA_START) {
        esp_wifi_connect();
    } else if (base == WIFI_EVENT && id == WIFI_EVENT_STA_DISCONNECTED) {
        const wifi_event_sta_disconnected_t *event = data;
        ESP_LOGW(TAG, "Wi-Fi lost (reason %d); rejoining", event->reason);
        vTaskDelay(pdMS_TO_TICKS(1000));
        esp_wifi_connect();
    } else if (base == IP_EVENT && id == IP_EVENT_STA_GOT_IP) {
        const ip_event_got_ip_t *event = data;
        ESP_LOGI(TAG, "joined %s as " IPSTR, CONFIG_LNS_WIFI_SSID, IP2STR(&event->ip_info.ip));
    }
}

/* Refreshes the info record and restarts a board that has been cut off
 * from the broker for too long, whatever the reason. */
static void health_task(void *context)
{
    (void)context;
    for (;;) {
        vTaskDelay(pdMS_TO_TICKS(INFO_INTERVAL_MS));
        if (s_connected) {
            s_last_connected_us = esp_timer_get_time();
            publish_info();
        } else if (esp_timer_get_time() - s_last_connected_us > OFFLINE_RESTART_US) {
            ESP_LOGE(TAG, "no broker for two minutes; restarting");
            esp_restart();
        }
    }
}

esp_err_t lns_link_start(const lns_link_config_t *config)
{
    s_config = *config;
    uint8_t mac[6];
    ESP_ERROR_CHECK(esp_read_mac(mac, ESP_MAC_WIFI_STA));
    snprintf(s_id, sizeof(s_id), "%02x%02x%02x%02x%02x%02x",
             mac[0], mac[1], mac[2], mac[3], mac[4], mac[5]);
    snprintf(s_prefix, sizeof(s_prefix), "lns/%s/%s/", s_config.role, s_id);

    esp_err_t status = nvs_flash_init();
    if (status == ESP_ERR_NVS_NO_FREE_PAGES || status == ESP_ERR_NVS_NEW_VERSION_FOUND) {
        ESP_ERROR_CHECK(nvs_flash_erase());
        status = nvs_flash_init();
    }
    ESP_ERROR_CHECK(status);
    ESP_ERROR_CHECK(esp_netif_init());
    ESP_ERROR_CHECK(esp_event_loop_create_default());
    s_netif = esp_netif_create_default_wifi_sta();
    char hostname[32];
    snprintf(hostname, sizeof(hostname), "lns-%s-%s", s_config.role, s_id + 6);
    esp_netif_set_hostname(s_netif, hostname);

    const wifi_init_config_t init = WIFI_INIT_CONFIG_DEFAULT();
    ESP_ERROR_CHECK(esp_wifi_init(&init));
    ESP_ERROR_CHECK(esp_event_handler_register(WIFI_EVENT, ESP_EVENT_ANY_ID, on_wifi, NULL));
    ESP_ERROR_CHECK(esp_event_handler_register(IP_EVENT, IP_EVENT_STA_GOT_IP, on_wifi, NULL));
    wifi_config_t wifi = {
        .sta = {
            .ssid = CONFIG_LNS_WIFI_SSID,
            .password = CONFIG_LNS_WIFI_PASSWORD,
            .threshold.authmode = WIFI_AUTH_WPA2_PSK,
            .scan_method = WIFI_ALL_CHANNEL_SCAN,
            .sort_method = WIFI_CONNECT_AP_BY_SIGNAL,
        },
    };
    ESP_ERROR_CHECK(esp_wifi_set_mode(WIFI_MODE_STA));
    ESP_ERROR_CHECK(esp_wifi_set_config(WIFI_IF_STA, &wifi));
    ESP_ERROR_CHECK(esp_wifi_start());
    /* Modem sleep delays and drops traffic from the access point; these
     * boards are mains powered. */
    ESP_ERROR_CHECK(esp_wifi_set_ps(WIFI_PS_NONE));

    char uri[64], will[64], client_id[32];
    snprintf(uri, sizeof(uri), "mqtt://%s:%d", CONFIG_LNS_BROKER_HOST, CONFIG_LNS_BROKER_PORT);
    topic(will, sizeof(will), "status");
    snprintf(client_id, sizeof(client_id), "lns-%s-%s", s_config.role, s_id);
    const esp_mqtt_client_config_t mqtt = {
        .broker.address.uri = uri,
        .credentials.client_id = client_id,
        .session = {
            .keepalive = 10,
            .last_will = {.topic = will, .msg = "offline", .qos = 1, .retain = 1},
        },
        .network = {.reconnect_timeout_ms = 2000, .timeout_ms = 5000},
        .buffer = {.size = 1024, .out_size = 4096},
    };
    s_client = esp_mqtt_client_init(&mqtt);
    if (s_client == NULL) return ESP_ERR_NO_MEM;
    ESP_ERROR_CHECK(esp_mqtt_client_register_event(s_client, ESP_EVENT_ANY_ID, on_mqtt, NULL));
    s_last_connected_us = esp_timer_get_time();
    ESP_ERROR_CHECK(esp_mqtt_client_start(s_client));
    return xTaskCreate(health_task, "lns_health", 4096, NULL, 3, NULL) == pdPASS ?
               ESP_OK : ESP_ERR_NO_MEM;
}
