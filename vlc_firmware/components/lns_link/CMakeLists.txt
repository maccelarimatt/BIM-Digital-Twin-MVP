idf_component_register(SRCS "lns_link.c"
                       INCLUDE_DIRS "include"
                       PRIV_REQUIRES esp_wifi esp_netif esp_event esp_timer esp_app_format
                                     mqtt nvs_flash log)
