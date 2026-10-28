#!/usr/bin/env bash
# Build and serve the digital twin over a temporary Raspberry Pi Wi-Fi hotspot.
# The Pi's usual Wi-Fi stays connected for the operator's own internet use
# only: the site, broker and plugs are reachable on the hotspot alone.
#
# Usage:
#   ./run.sh               # build + serve in Docker (no sensor or plug access)
#   ./run.sh --no-docker   # build + serve on the host: live BME280, camera, smart plugs
#   ./run.sh --no-hotspot  # serve on this Pi only (http://localhost), no hotspot or plugs
#
# To start it automatically at boot, see ./autostart.sh.

set -Eeuo pipefail

USE_DOCKER=true
USE_HOTSPOT=true
for arg in "$@"; do
  case "$arg" in
    --no-docker) USE_DOCKER=false ;;
    --no-hotspot) USE_HOTSPOT=false ;;
    -h|--help) sed -n '2,11p' "${BASH_SOURCE[0]}"; exit 0 ;;
    *) printf 'Unknown option: %s\n' "$arg" >&2; exit 1 ;;
  esac
done

readonly REPO_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
readonly IMAGE_NAME="bim-digital-twin-local"
readonly CONTAINER_NAME="bim-digital-twin-local-$$"
readonly RADIO_HELPER="$REPO_DIR/hotspot/radio.sh"
readonly STATE_DIR=/run/bidvest-twin
readonly HOTSPOT_ADDRESS=10.42.0.1
readonly MQTT_LOCAL_PORT=1884
# Short and space-free: ESP32 plugs handle long (32-byte) names unreliably.
readonly HOTSPOT_SSID="${HOTSPOT_SSID:-BidvestTwinLab}"
readonly HOTSPOT_PASSWORD="${HOTSPOT_PASSWORD:-BidvestTwin}"
readonly WIFI_INTERFACE="${WIFI_INTERFACE:-wlan0}"
# Optional extra hotspot address (CIDR); see hotspot/radio.sh.
readonly HOTSPOT_EXTRA_ADDRESS="${HOTSPOT_EXTRA_ADDRESS:-}"
# Optional: 1 holds the Wi-Fi client on its access point; see hotspot/radio.sh.
readonly HOTSPOT_PIN_CLIENT="${HOTSPOT_PIN_CLIENT:-0}"
readonly PORT="${PORT:-80}"
readonly PI_HOSTNAME="$(hostname -s)"
readonly TWIN_DOMAIN="${TWIN_DOMAIN:-${PI_HOSTNAME}.local}"

readonly SERVICE_NAME=bidvest-twin

die() {
  printf 'Error: %s\n' "$*" >&2
  exit 1
}

# The boot service (./autostart.sh) runs this script as root with TWIN_USER
# set. Root does the radio and firewall work directly; the build and the web
# server drop to TWIN_USER so build files stay theirs and the server keeps
# that user's i2c/video group access.
service_mode=false
RUN_AS_USER=()
if (( EUID == 0 )) && [[ -n "${TWIN_USER:-}" ]]; then
  id -u "$TWIN_USER" >/dev/null 2>&1 || die "TWIN_USER '$TWIN_USER' does not exist."
  service_mode=true
  RUN_AS_USER=(
    setpriv --reuid="$(id -u "$TWIN_USER")" --regid="$(id -g "$TWIN_USER")" --init-groups
    env HOME="$(getent passwd "$TWIN_USER" | cut -d: -f6)" USER="$TWIN_USER" LOGNAME="$TWIN_USER"
  )
elif command -v systemctl >/dev/null 2>&1 \
    && systemctl is-active --quiet "$SERVICE_NAME" 2>/dev/null; then
  die "The digital twin is already running as the $SERVICE_NAME boot service.
Stop it first with: sudo systemctl stop $SERVICE_NAME"
fi

if [[ "$USE_DOCKER" == true ]]; then
  command -v docker >/dev/null 2>&1 || die \
    "Docker is not installed. Install it with: curl -sSL https://get.docker.com | sh"
else
  command -v python3 >/dev/null 2>&1 || die "python3 is required. Run ./setup.sh first."
  command -v npm >/dev/null 2>&1 || die "Node.js/npm is required. Run ./setup.sh first."
fi
if [[ "$USE_HOTSPOT" == true ]]; then
  command -v nmcli >/dev/null 2>&1 || die \
    "NetworkManager is required to create the Wi-Fi hotspot (nmcli was not found)."
  command -v iw >/dev/null 2>&1 || die "iw is required to create the Wi-Fi hotspot."
fi
command -v sudo >/dev/null 2>&1 || die "sudo is required to manage the Wi-Fi hotspot."

plugs_enabled=false
if [[ "$USE_HOTSPOT" == true && "$USE_DOCKER" == false ]]; then
  if ! command -v mosquitto >/dev/null 2>&1; then
    printf 'Note: smart plugs disabled -- mosquitto is not installed (run ./setup.sh).\n'
  elif ! python3 -c 'import paho.mqtt.client' 2>/dev/null; then
    printf 'Note: smart plugs disabled -- python3-paho-mqtt is not installed (run ./setup.sh).\n'
  else
    plugs_enabled=true
  fi
fi

[[ "$PORT" =~ ^[0-9]+$ ]] && (( PORT >= 1 && PORT <= 65535 )) || die \
  "PORT must be a number between 1 and 65535 (received: $PORT)."
(( ${#HOTSPOT_PASSWORD} >= 8 && ${#HOTSPOT_PASSWORD} <= 63 )) || die \
  "HOTSPOT_PASSWORD must contain between 8 and 63 characters."

sudo -v || die "Administrator access is required to create the Wi-Fi hotspot."

DOCKER=(docker)
if [[ "$USE_DOCKER" == true ]] && ! docker info >/dev/null 2>&1; then
  printf 'Docker requires administrator access; sudo may ask for your password.\n'
  sudo docker info >/dev/null || die "Could not connect to the Docker service."
  DOCKER=(sudo docker)
fi

container_pid=""
hotspot_created=false
portal_config_installed=false
original_port_start=""
mosquitto_pid=""
sudo_keepalive_pid=""
cleanup() {
  local exit_status=$?
  trap - EXIT INT TERM

  if [[ -n "$original_port_start" ]]; then
    sudo sysctl -q -w "net.ipv4.ip_unprivileged_port_start=$original_port_start" || true
  fi

  if [[ -n "$container_pid" ]]; then
    printf '\nStopping the digital twin...\n'
    "${DOCKER[@]}" stop --time 10 "$CONTAINER_NAME" >/dev/null 2>&1 || true
    wait "$container_pid" 2>/dev/null || true
  fi

  if [[ -n "$mosquitto_pid" ]]; then
    kill "$mosquitto_pid" 2>/dev/null || true
    wait "$mosquitto_pid" 2>/dev/null || true
  fi

  if [[ "$hotspot_created" == true ]]; then
    printf 'Removing the temporary Wi-Fi hotspot...\n'
    sudo "$RADIO_HELPER" teardown || true
    sudo rm -f "$STATE_DIR/hotspot.env"
  fi

  if [[ -n "$sudo_keepalive_pid" ]]; then
    kill "$sudo_keepalive_pid" 2>/dev/null || true
  fi

  if [[ "$portal_config_installed" == true ]]; then
    sudo rm -f /etc/NetworkManager/dnsmasq-shared.d/bidvest-twin-captive.conf
  fi

  exit "$exit_status"
}
trap cleanup EXIT INT TERM

cd "$REPO_DIR"

printf 'Building the digital twin (the first build may take a few minutes)...\n'
if [[ "$USE_DOCKER" == true ]]; then
  "${DOCKER[@]}" build --tag "$IMAGE_NAME" .
else
  # Skip the build when nothing it reads has changed since the last one,
  # which keeps boot (and service restarts) quick and offline-safe.
  stale="$(find frontend model/electronicslab.ifc \
    \( -path frontend/node_modules -o -path frontend/dist \
       -o -path frontend/public/electronicslab.frag \
       -o -path frontend/public/fragments-worker.mjs \) -prune \
    -o -type f -newer frontend/dist/index.html -print -quit 2>/dev/null || echo missing)"
  if [[ -f frontend/dist/index.html && -z "$stale" ]]; then
    printf 'Frontend is up to date; skipping the build.\n'
  elif ! (
    cd frontend
    { [[ -d node_modules ]] || "${RUN_AS_USER[@]}" npm install --no-audit --no-fund; } \
      && "${RUN_AS_USER[@]}" npm run build
  ); then
    # Unattended at boot, an older site beats no site at all.
    [[ "$service_mode" == true && -f frontend/dist/index.html ]] || die "The frontend build failed."
    printf 'Warning: the frontend build failed; serving the previous build.\n'
  fi
fi

# The web server calls the radio helper through `sudo -n` to join a new
# plug's setup network, so keep this session's sudo ticket fresh. The boot
# service uses a sudoers rule for the helper instead (./autostart.sh).
if [[ "$service_mode" == false ]]; then
  ( while sleep 60; do sudo -n -v 2>/dev/null || exit 0; done ) &
  sudo_keepalive_pid=$!
fi

server_env=()
# Lab-side addresses only; never 0.0.0.0, which would include the building Wi-Fi.
listen_addresses=(127.0.0.1)
if [[ "$USE_HOTSPOT" == true ]]; then
  printf '\nCreating the temporary Wi-Fi hotspot (your current Wi-Fi stays connected)...\n'
  sudo install -d -m 0755 /etc/NetworkManager/dnsmasq-shared.d
  sudo install -m 0644 \
    "$REPO_DIR/hotspot/dnsmasq-captive.conf" \
    /etc/NetworkManager/dnsmasq-shared.d/bidvest-twin-captive.conf
  portal_config_installed=true

  sudo install -d -m 0755 "$STATE_DIR"
  printf 'WIFI_INTERFACE=%q\nHOTSPOT_SSID=%q\nHOTSPOT_PASSWORD=%q\nHOTSPOT_ADDRESS=%q\nHOTSPOT_EXTRA_ADDRESS=%q\nHOTSPOT_PIN_CLIENT=%q\n' \
    "$WIFI_INTERFACE" "$HOTSPOT_SSID" "$HOTSPOT_PASSWORD" "$HOTSPOT_ADDRESS" "$HOTSPOT_EXTRA_ADDRESS" "$HOTSPOT_PIN_CLIENT" \
    | sudo tee "$STATE_DIR/hotspot.env" >/dev/null
  sudo chmod 0600 "$STATE_DIR/hotspot.env"
  hotspot_created=true
  # The plugs are 2.4 GHz-only and the hotspot must share the client's
  # channel, so a 5 GHz connection first moves to the same network's
  # 2.4 GHz access point. The saved profile is restored on exit.
  sudo "$RADIO_HELPER" band-lock
  sudo "$RADIO_HELPER" ap-up

  # Advertise raspberrypi.local on the newly-created network when Avahi exists.
  if command -v systemctl >/dev/null 2>&1 \
      && ! systemctl is-active --quiet avahi-daemon; then
    sudo systemctl start avahi-daemon || true
  fi

  listen_addresses+=("$HOTSPOT_ADDRESS")
  server_env+=(
    CAPTIVE_PORTAL_URL="http://$HOTSPOT_ADDRESS/"
    WIFI_INTERFACE="$WIFI_INTERFACE"
    HOTSPOT_SSID="$HOTSPOT_SSID"
    HOTSPOT_PASSWORD="$HOTSPOT_PASSWORD"
    HOTSPOT_ADDRESS="$HOTSPOT_ADDRESS"
  )

  if [[ "$plugs_enabled" == true ]]; then
    mosquitto -c "$REPO_DIR/hotspot/mosquitto.conf" &
    mosquitto_pid=$!
    sleep 1
    if kill -0 "$mosquitto_pid" 2>/dev/null; then
      server_env+=(
        MQTT_HOST=127.0.0.1
        MQTT_PORT="$MQTT_LOCAL_PORT"
        TWIN_RADIO_HELPER="$RADIO_HELPER"
      )
    else
      mosquitto_pid=""
      printf 'Warning: the MQTT broker failed to start; smart plugs are unavailable.\n'
    fi
  fi

  printf '\nConnect another device to the hotspot using:\n'
  printf '  Wi-Fi name:     %s\n' "$HOTSPOT_SSID"
  printf '  Wi-Fi password: %s\n' "$HOTSPOT_PASSWORD"
fi

port_suffix=""
[[ "$PORT" == 80 ]] || port_suffix=":$PORT"
printf '\nOpen the digital twin at:\n'
if [[ "$USE_HOTSPOT" == true ]]; then
  printf '  On the hotspot:  http://%s%s/\n' "$HOTSPOT_ADDRESS" "$port_suffix"
  printf '  Alternate:       http://%s%s/\n' "$TWIN_DOMAIN" "$port_suffix"
fi
printf '  On this Pi:      http://localhost%s/\n' "$port_suffix"
printf '(Not reachable from %s -- that connection is only for this Pi'"'"'s own internet.)\n' \
  "$(nmcli -g GENERAL.CONNECTION device show "$WIFI_INTERFACE" 2>/dev/null || echo 'the building Wi-Fi')"

if [[ "$service_mode" == true ]]; then
  printf '\nRunning as the %s boot service. Stop it with: sudo systemctl stop %s\n\n' \
    "$SERVICE_NAME" "$SERVICE_NAME"
else
  printf '\nLeave this command running. Press Ctrl+C to stop the site.\n\n'
fi

if [[ "$USE_DOCKER" == true ]]; then
  docker_args=()
  [[ "$USE_HOTSPOT" == true ]] && docker_args=(--env "CAPTIVE_PORTAL_URL=http://$HOTSPOT_ADDRESS/")
  for address in "${listen_addresses[@]}"; do
    docker_args+=(--publish "${address}:${PORT}:8000")
  done
  "${DOCKER[@]}" run --rm --init \
    --name "$CONTAINER_NAME" \
    --restart no \
    --stop-timeout 10 \
    "${docker_args[@]}" \
    "$IMAGE_NAME" &
  container_pid=$!
  wait "$container_pid"
else
  # The server runs as this user (not root) so it keeps its i2c/video
  # group access; lowering the privileged-port floor lets it bind :80.
  # The original value is restored on exit.
  current_port_start="$(sysctl -n net.ipv4.ip_unprivileged_port_start)"
  if (( PORT < current_port_start )); then
    original_port_start="$current_port_start"
    sudo sysctl -q -w "net.ipv4.ip_unprivileged_port_start=$PORT"
  fi
  # Foreground, so Ctrl+C reaches Python directly and it releases the
  # camera before the EXIT trap tears down the hotspot.
  host_args=()
  for address in "${listen_addresses[@]}"; do host_args+=(--host "$address"); done
  "${RUN_AS_USER[@]}" env "${server_env[@]}" python3 pysim/server.py "${host_args[@]}" --port "$PORT"
fi
