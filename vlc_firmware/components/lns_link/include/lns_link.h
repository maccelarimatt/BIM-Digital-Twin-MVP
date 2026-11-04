#pragma once

/* Wi-Fi and MQTT for every LightNet-Sense board (see vlc_firmware/PROTOCOL.md).
 *
 * The board joins the twin's Wi-Fi as an ordinary client and connects to the
 * broker on the Pi. Everything it sends goes to lns/<role>/<id>/<leaf>,
 * where <id> is its station MAC as 12 lower-case hex digits. On connecting
 * it publishes "online" (retained) to .../status, with "offline" as its
 * last will, and its retained .../info record, which it refreshes every
 * ten seconds. A board that cannot reach the broker for two minutes
 * restarts itself. */

#include <stdbool.h>
#include <stddef.h>

#include "esp_err.h"

/* Called on the MQTT task for each message on a subscribed leaf. */
typedef void (*lns_link_message_cb)(const char *leaf, const char *data, int length);

typedef struct {
    const char *role;             /* "ceiling" or "rx" */
    const char *subscribe_leaf;   /* NULL for none, e.g. "set" */
    lns_link_message_cb on_message;
    void (*on_connected)(void);   /* republish retained state, MQTT task */
    /* Appends role-specific members to the info record: writes at most
     * `size` bytes of `"key":value,...` (no braces) and returns the length. */
    int (*info_fields)(char *buffer, size_t size);
} lns_link_config_t;

esp_err_t lns_link_start(const lns_link_config_t *config);
bool lns_link_connected(void);
/* Publishes to lns/<role>/<id>/<leaf>. False when offline or not queued. */
bool lns_link_publish(const char *leaf, const void *data, int length, int qos, bool retain);
const char *lns_link_id(void);
