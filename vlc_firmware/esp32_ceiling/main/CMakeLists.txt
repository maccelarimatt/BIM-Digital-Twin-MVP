idf_component_register(SRCS "main.c" "ceiling_leds.c" "am2301.c" "am2301_decode.c"
                       INCLUDE_DIRS "."
                       REQUIRES esp_driver_gpio esp_driver_gptimer esp_timer
                       PRIV_REQUIRES lns_link json)
