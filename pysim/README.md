# pysim/

The twin's web server. One Python process serves the built dashboard
(`frontend/dist/`) and every JSON API; `run.sh` starts it on the Pi.

| File | What it does |
| --- | --- |
| `server.py` | HTTP server, routes and startup |
| `sensors.py` | BME280 over I2C and the lab's Pi camera |
| `plugs.py` | Tasmota smart plugs over MQTT, plug setup, station allocations |
| `status_settings.py` | station colours and the in-use threshold |
| `assistant.py` | help chatbot, answering from a live snapshot of the lab |
| `vlc.py` | VLC room ESPs over MQTT (see `../vlc_firmware/PROTOCOL.md`) |
| `vlc_waveforms.py` | photodiode plots, statistics and frequency estimates |
| `vlc_position.py` | light-sensing position model (training and live prediction) |
| `vlc_camera.py`, `vlc_people.py` | VLC ceiling camera stills and people tracking |
| `static/` | placeholder page, served only when the frontend is not built |

Dependencies come from apt (`../setup.sh`): numpy, OpenCV, paho-mqtt and
picamera2. Every hardware source is optional and reports itself as
unavailable when missing, so the server also runs on a laptop:

```bash
python3 pysim/server.py          # http://localhost:8000/
```
