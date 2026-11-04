# VLC room device code

Everything that runs on the VLC room's hardware, rather than on this Pi. It
replaces the LightNet-Sense Mesh-Lite/UDP firmware (in
`~/Desktop/investigations/firmware`). Every device joins the twin's Wi-Fi and
talks MQTT to the Pi; the protocol is in [PROTOCOL.md](PROTOCOL.md).

| Folder | Flash onto | What it does |
| --- | --- | --- |
| `esp32_ceiling/` | the ceiling ESP32-S3 (MAC `28:84:85:50:55:7c`) | six LED transmitters, 1–1000 Hz each, and the AM2301 |
| `esp32_wall_rx/` | all four wall ESP32-S3 receivers (same image) | two photodiodes each, 4,000 samples/s, streamed to the Pi |
| `components/lns_link/` | (shared by both ESP projects) | Wi-Fi, MQTT, online/offline status, info record, self-restart |
| `camera_pi/` | the ceiling camera Pi | sends camera stills over MQTT while the twin asks; setup in the [main README](../README.md#vlc-room-lightnet-sense) |

The ESP projects are standard ESP-IDF 5.4 projects. They have not been
compiled yet, so expect to fix small build errors the first time.

## Wiring

GPIO numbers are the ESP32-S3's. The header positions are for the
ESP32-S3-DevKitC-1, the board these were built on (two USB ports, 16 MB
flash); on another board go by the GPIO labels on the silkscreen.

```
ESP32-S3-DevKitC-1, USB ports at the bottom, J1 = left header
J1 pin:  1 3V3   2 3V3   3 RST   4 G4    5 G5    6 G6    7 G7    8 G15
         9 G16  10 G17  11 G18  12 G8   13 G3   14 G46  15 G9   16 G10
        17 G11  18 G12  19 G13  20 G14  21 5V   22 GND
```

Everything the twin uses sits on J1, and the six LED outputs are six
neighbouring pins (J1-15 to J1-20).

### Ceiling ESP

| Connection | GPIO | J1 pin | Change from the old wiring |
| --- | ---: | ---: | --- |
| LED driver, outer south-west | 9 | 15 | none |
| LED driver, outer south-east | 10 | 16 | none |
| LED driver, outer north-west | 11 | 17 | none |
| LED driver, **inner north-west** | **12** | **18** | **move from GPIO 46 (J1-14)** |
| LED driver, outer north-east | 13 | 19 | none |
| LED driver, **inner south-east** | **14** | **20** | **move from GPIO 3 (J1-13)** |
| AM2301 data | 8 | 12 | none; 4.7 kΩ pull-up from data to 3V3 |
| AM2301 VCC | 3V3 | 1 | none |
| AM2301 GND | GND | 22 | none |
| LED driver ground | GND | 22 (or J3-1) | none; common ground with every driver |
| Board power | 5V or USB | 21 | none |

GPIO 3 and 46 are strapping pins: a driver circuit pulling them during reset
can upset boot, so the two inner LEDs move to 12 and 14, which the old image
drove but nothing used. Each output drives the existing transistor/MOSFET
stage, not an LED directly.

### Wall receivers (all four the same)

| Connection | GPIO | J1 pin | ADC | Change from the old wiring |
| --- | ---: | ---: | --- | --- |
| LEFT photodiode (MCP601 output) | 10 | 16 | ADC1 ch 9 | none |
| **RIGHT photodiode (MCP601 output)** | **9** | **15** | ADC1 ch 8 | **move from GPIO 15 (J1-8)** |
| Sub-board supply | 3V3 | 1 or 2 | | none |
| Sub-board ground | GND | 22 | | none; shared ground |
| Board power | 5V or USB | 21 | | none |

GPIO 15 is on ADC2, which the Wi-Fi radio also uses, so the old RIGHT channel
lost samples whenever the board transmitted. Both inputs now on ADC1 can be
sampled together by the ADC's own DMA clock. The north board has no RIGHT
photodiode: leave GPIO 9 unconnected there (the twin already ignores it).

Keep each amplifier output between 0 and about 3.1 V (the ADC's range at
12 dB attenuation); anything above 3.3 V damages the pin.

If a board ends up wired the other way round, swap the pins in
`idf.py menuconfig` → **LightNet-Sense wall receiver** instead of
resoldering (both must be GPIO 1–10).

## Build and flash

With ESP-IDF 5.4 installed (the VS Code ESP-IDF extension, or Espressif's
installer), plug the board into the port marked **UART** and run, from the
repository root:

```bash
cd vlc_firmware/esp32_ceiling        # or vlc_firmware/esp32_wall_rx
idf.py build
idf.py -p /dev/ttyUSB0 flash monitor # COM5 etc. on Windows; Ctrl+] leaves the monitor
```

In the VS Code extension: open the project folder, set the target to
`esp32s3`, then **Build, Flash and Monitor**. If flashing does not start,
hold **BOOT**, tap **RST**, release **BOOT** and try again. The same
`esp32_wall_rx` image goes on all four receivers: the Pi tells them apart by
MAC.

The Wi-Fi name, password and broker default to `BidvestTwinLab`,
`BidvestTwin` and `10.42.0.1`, as `run.sh` sets up. To change them (for the
dedicated access point, say), use `idf.py menuconfig` → **LightNet-Sense
link**, then build and flash again.

## Checking a board

Serial at 115200 baud (`python3 -m serial.tools.miniterm /dev/ttyUSB0 115200`)
shows `LNS_CEILING_READY` or `LNS_RX_READY`, then the Wi-Fi join and
`broker connected`. On the Pi:

```bash
mosquitto_sub -h 10.42.0.1 -t 'lns/+/+/status' -t 'lns/+/+/info' -v
```

Every board should say `online` within a few seconds of power-up and appear
on the twin's **VLC Room** page. A receiver's info counts `dropped_blocks`
(the Wi-Fi could not keep up) and `adc_overflows` (sampling fell behind);
both should stay at 0.
