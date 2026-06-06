"""
Thin wrapper around paho-mqtt that exposes a simpler subscribe/publish
interface to the rest of the bridge.

Uses the v2 callback API (CallbackAPIVersion.VERSION2). paho-mqtt does
not natively support per-topic callbacks, so this wrapper keeps a
{subscription -> callback} dict and dispatches messages itself using
paho's topic-matching helper so that wildcards like 'twin/command/load/+'
work correctly.
"""

from __future__ import annotations

import json
import logging
from typing import Any, Callable

from paho.mqtt.client import Client, CallbackAPIVersion
from paho.mqtt.client import topic_matches_sub
from paho.mqtt.client import MQTTMessage


logger = logging.getLogger(__name__)

# Type alias for a per-topic message handler.
#   topic:    the concrete topic the message arrived on
#   payload:  the raw bytes payload as a UTF-8 string (or the original
#             bytes if it failed to decode)
MessageHandler = Callable[[str, str], None]


class MqttClient:
    """Wraps a paho-mqtt Client for the bridge's needs.

    Designed for a single broker on localhost; no reconnect/backoff
    sophistication beyond paho's defaults.
    """

    def __init__(self, host: str = "localhost", port: int = 1883,
                 client_id: str = "apartment-bridge"):
        self.host = host
        self.port = port
        self._handlers: dict[str, MessageHandler] = {}
        self._client = Client(
            callback_api_version=CallbackAPIVersion.VERSION2,
            client_id=client_id,
        )
        self._client.on_connect = self._on_connect
        self._client.on_disconnect = self._on_disconnect
        self._client.on_message = self._on_message

    # ------------------------------------------------------------------
    # Lifecycle
    # ------------------------------------------------------------------
    def connect(self) -> None:
        """Connect to the broker and start the network loop in a
        background thread."""
        logger.info("Connecting to MQTT broker at %s:%d", self.host, self.port)
        self._client.connect(self.host, self.port, keepalive=60)
        self._client.loop_start()

    def disconnect(self) -> None:
        """Cleanly stop the network loop and disconnect."""
        logger.info("Disconnecting from MQTT broker")
        self._client.loop_stop()
        try:
            self._client.disconnect()
        except Exception as exc:  # noqa: BLE001
            logger.warning("Error disconnecting MQTT client: %s", exc)

    # ------------------------------------------------------------------
    # Public API
    # ------------------------------------------------------------------
    def subscribe(self, topic: str, callback: MessageHandler, qos: int = 0) -> None:
        """Register `callback` for messages matching `topic`.

        `topic` may include MQTT wildcards (`+`, `#`). The callback is
        invoked from paho's network thread, so keep it short and avoid
        blocking calls.
        """
        self._handlers[topic] = callback
        self._client.subscribe(topic, qos=qos)
        logger.info("Subscribed to %s", topic)

    def publish(self, topic: str, payload: Any, qos: int = 0,
                retain: bool = False) -> None:
        """Publish `payload` to `topic`.

        Non-string payloads are JSON-encoded. Strings, ints, and floats
        are sent as their str() representation, which keeps the wire
        format readable for hand-driven tests with mosquitto_sub.
        """
        if isinstance(payload, (dict, list)):
            body: str | bytes = json.dumps(payload, separators=(",", ":"))
        else:
            body = str(payload)
        self._client.publish(topic, body, qos=qos, retain=retain)

    # ------------------------------------------------------------------
    # paho callbacks (v2 signatures)
    # ------------------------------------------------------------------
    def _on_connect(self, client, userdata, flags, reason_code, properties):
        if reason_code == 0:
            logger.info("MQTT connected (reason_code=%s)", reason_code)
            # Re-subscribe on reconnect: paho will not do this for us.
            # Snapshot the dict -- main thread may still be calling
            # subscribe() while the CONNACK is being processed.
            for topic in list(self._handlers):
                client.subscribe(topic)
        else:
            logger.error("MQTT connect failed: %s", reason_code)

    def _on_disconnect(self, client, userdata, disconnect_flags,
                       reason_code, properties):
        logger.info("MQTT disconnected (reason_code=%s)", reason_code)

    def _on_message(self, client, userdata, message: MQTTMessage):
        try:
            payload = message.payload.decode("utf-8")
        except UnicodeDecodeError:
            payload = message.payload  # leave as bytes for the handler

        # Dispatch to every registered subscription whose filter matches
        # this concrete topic. paho's helper handles `+` and `#` wildcards.
        dispatched = False
        for sub, handler in self._handlers.items():
            if topic_matches_sub(sub, message.topic):
                dispatched = True
                try:
                    handler(message.topic, payload)
                except Exception:  # noqa: BLE001
                    logger.exception("Handler for %s raised", sub)
        if not dispatched:
            logger.debug("No handler matched topic %s", message.topic)
