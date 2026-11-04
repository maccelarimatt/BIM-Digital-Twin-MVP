# LightNet-Sense on the twin network

The VLC room's hardware (one ceiling ESP32-S3, four wall ESP32-S3 receivers and
the ceiling camera Pi) reaches the digital twin the same way the smart plugs
do: each device joins the twin's Wi-Fi as an ordinary client and talks MQTT to
the broker on the Pi.

```
                    BidvestTwinLab Wi-Fi (Pi hotspot now, dedicated AP later)
  ┌──────────────┐                                                  ┌─────────────────────┐
  │ ceiling ESP  │──┐                                               │ Pi 10.42.0.1        │
  │ 4× wall RX   │──┼── MQTT :1883 ───────────────────────────────► │ mosquitto           │
  │ camera Pi    │──┤                                               │  ├ pysim/plugs.py   │
  │ smart plugs  │──┘                                               │  └ pysim/vlc*.py    │
  └──────────────┘                                                  │ web server :80      │
                                                                    └─────────────────────┘
```

## What it replaced

| Before | Now |
| --- | --- |
| A second hotspot, `LNS-2.4G`, so only one twin could be live at a time | One Wi-Fi for everything: `BidvestTwinLab` |
| ESP-Mesh-Lite: wall boards relayed through the ceiling ESP, with NAPT | Every board joins the Wi-Fi directly (star) |
| Hand-made UDP protocol on port 5557, nonces, broadcast discovery, source-endpoint tracking | MQTT topics on the broker the plugs already use |
| A server watchdog that deauthenticated a silent ceiling ESP | MQTT last will marks a board offline; a board that cannot reach the broker for 2 min restarts itself |
| JSON waveforms with a timestamp per sample (≈ 90 kB/s per board) | Binary blocks timed by sample index (≈ 16 kB/s per board) |
| RIGHT photodiode on GPIO 15 (ADC2, shared with Wi-Fi, lost ~10% of samples) | RIGHT on GPIO 9 (ADC1), sampled by the ADC's DMA clock |
| Camera Pi on a fixed 192.168.1.50, extra address on the hotspot, HTTP MJPEG pulled by the server | Camera Pi on DHCP; it publishes stills over MQTT only while asked |

## Topics

Every device publishes under `lns/<role>/<id>/`, where `<role>` is `ceiling`,
`rx` or `camera`, and `<id>` is the ESP's station MAC as 12 lower-case hex
digits (`28848550557c`) or the camera Pi's host name.

| Topic | From | Payload | QoS | Retained |
| --- | --- | --- | --- | --- |
| `lns/<role>/<id>/status` | every device | `online`, or `offline` as its last will | 1 | yes |
| `lns/<role>/<id>/info` | every device | JSON, on connecting and every 10 s (below) | 1 | yes |
| `lns/rx/<id>/wave` | wall receiver | binary wave block, 10 a second (below) | 0 | no |
| `lns/ceiling/<id>/leds` | ceiling | JSON LED frequencies, on connecting and after every command | 1 | yes |
| `lns/ceiling/<id>/env` | ceiling | JSON AM2301 reading, every 2.5 s | 0 | no |
| `lns/ceiling/<id>/set` | Pi | JSON command | 1 | no |
| `lns/camera/<id>/frame` | camera | one JPEG (960×720) | 0 | no |
| `lns/camera/want` | Pi | `{"fps": 2}`; frames flow for 10 s after the latest | 0 | no |

A board is **live** on the Pi while its status is not `offline` and its last
non-retained message (wave, env) is under 5 s old. The broker publishes the
last will about 15 s (1.5 × the 10 s keepalive) after a board vanishes.

### info

```json
{"role":"rx","id":"28848550abb4","firmware":"…","ip":"10.42.0.57","rssi_dbm":-52,
 "uptime_s":3600,"free_heap":201000,
 "sample_rate_hz":4000,"block_samples":400,"pins":{"left":10,"right":9},
 "sent_blocks":36000,"dropped_blocks":0,"adc_overflows":0}
```

The ceiling's info has `led_gpios` and `am2301_gpio` instead of the receiver
fields; the camera's has its frame size and sensor mode.

### Ceiling: set and leds

Set one LED, or every LED by leaving out `gpio`. `id` is optional (any
unsigned 32-bit number) and comes back as `ack`:

```json
{"id": 17, "gpio": 9, "hz": 80}
{"id": 18, "hz": 80}
```

The reply is the retained `leds` record:

```json
{"leds":[{"gpio":9,"hz":80},{"gpio":10,"hz":1},…],"ack":17,"error":null}
```

Frequencies are whole hertz from 1 to 1000 at 50% duty. A rejected command
leaves the LEDs as they were and sets `error`. The Pi treats a frequency as
applied only when the matching `ack` arrives with it, retrying three times.

### Ceiling: env

```json
{"status":"ok","temperature_c":23.4,"humidity_percent":55.5}
{"status":"timeout","temperature_c":null,"humidity_percent":null}
```

### Wall receiver: wave block

Little-endian, a 24-byte header then the samples:

| Offset | Type | Field |
| ---: | --- | --- |
| 0 | u8 | version, 1 |
| 1 | u8 | channels, 2 (LEFT, RIGHT) |
| 2 | u16 | samples per channel in this block, *n* (400) |
| 4 | u32 | samples per second per channel (4000) |
| 8 | u32 | boot id, random on each start |
| 12 | u32 | flags: bit 0 = the ADC buffer overflowed just before this block |
| 16 | u64 | stream index of the first sample |
| 24 | u16 × 2*n* | millivolts, interleaved LEFT, RIGHT; `0xFFFF` = no reading |

Sample *k* of the stream was taken *k* / rate seconds after sampling began, so
there are no per-sample timestamps. A block whose first index is beyond the
previous block's end, or that has the overflow flag, follows a gap. A new boot
id starts a new stream. In Python:

```python
version, channels, n, rate, boot, flags, first = struct.unpack_from("<BBHIIIQ", payload)
mv = np.frombuffer(payload, "<u2", offset=24).reshape(n, 2)
```

## Adding a board

Flash the image (see [README.md](README.md)); it joins the Wi-Fi and appears
on the VLC Room page by itself. A wall receiver's wall and fitted photodiodes
are looked up by MAC in `RECEIVERS` in `pysim/vlc.py`; an unknown receiver is
shown as "Unmapped board".

## Checking from the Pi

```bash
mosquitto_sub -h 10.42.0.1 -t 'lns/+/+/status' -t 'lns/+/+/info' -v      # who is there
mosquitto_sub -h 10.42.0.1 -t 'lns/ceiling/+/env' -v                     # AM2301
mosquitto_pub -h 10.42.0.1 -t lns/ceiling/28848550557c/set -m '{"hz":80}' # every LED to 80 Hz
```
