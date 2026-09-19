#!/usr/bin/env bash
# Build and serve the digital twin over a temporary Raspberry Pi Wi-Fi hotspot.
#
# Usage:
#   ./run.sh              # build + serve in Docker (no sensor access)
#   ./run.sh --no-docker  # build + serve on the host, with live BME280 + camera

set -Eeuo pipefail

USE_DOCKER=true
for arg in "$@"; do
  case "$arg" in
    --no-docker) USE_DOCKER=false ;;
    -h|--help) sed -n '2,6p' "${BASH_SOURCE[0]}"; exit 0 ;;
    *) printf 'Unknown option: %s\n' "$arg" >&2; exit 1 ;;
  esac
done

readonly REPO_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
readonly IMAGE_NAME="bim-digital-twin-local"
readonly CONTAINER_NAME="bim-digital-twin-local-$$"
readonly HOTSPOT_CONNECTION="bidvest-twin-hotspot-$$"
readonly HOTSPOT_SSID="${HOTSPOT_SSID:-Bidvest Smart Solutions Twin Lab}"
readonly HOTSPOT_PASSWORD="${HOTSPOT_PASSWORD:-BidvestTwin}"
readonly WIFI_INTERFACE="${WIFI_INTERFACE:-wlan0}"
readonly PORT="${PORT:-80}"
readonly PI_HOSTNAME="$(hostname -s)"
readonly TWIN_DOMAIN="${TWIN_DOMAIN:-${PI_HOSTNAME}.local}"

die() {
  printf 'Error: %s\n' "$*" >&2
  exit 1
}

if [[ "$USE_DOCKER" == true ]]; then
  command -v docker >/dev/null 2>&1 || die \
    "Docker is not installed. Install it with: curl -sSL https://get.docker.com | sh"
else
  command -v python3 >/dev/null 2>&1 || die "python3 is required. Run ./setup.sh first."
  command -v npm >/dev/null 2>&1 || die "Node.js/npm is required. Run ./setup.sh first."
fi
command -v nmcli >/dev/null 2>&1 || die \
  "NetworkManager is required to create the Wi-Fi hotspot (nmcli was not found)."
command -v sudo >/dev/null 2>&1 || die "sudo is required to manage the Wi-Fi hotspot."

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

  if [[ "$hotspot_created" == true ]]; then
    printf 'Removing the temporary Wi-Fi hotspot...\n'
    sudo nmcli connection down "$HOTSPOT_CONNECTION" >/dev/null 2>&1 || true
    sudo nmcli connection delete "$HOTSPOT_CONNECTION" >/dev/null 2>&1 || true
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
  (
    cd frontend
    [[ -d node_modules ]] || npm install --no-audit --no-fund
    npm run build
  )
fi

printf '\nCreating the temporary Wi-Fi hotspot...\n'
sudo install -d -m 0755 /etc/NetworkManager/dnsmasq-shared.d
sudo install -m 0644 \
  "$REPO_DIR/hotspot/dnsmasq-captive.conf" \
  /etc/NetworkManager/dnsmasq-shared.d/bidvest-twin-captive.conf
portal_config_installed=true
sudo nmcli connection add \
  type wifi \
  ifname "$WIFI_INTERFACE" \
  con-name "$HOTSPOT_CONNECTION" \
  autoconnect no \
  ssid "$HOTSPOT_SSID" >/dev/null
hotspot_created=true
sudo nmcli connection modify "$HOTSPOT_CONNECTION" \
  802-11-wireless.mode ap \
  802-11-wireless.band bg \
  wifi-sec.key-mgmt wpa-psk \
  wifi-sec.psk "$HOTSPOT_PASSWORD" \
  ipv4.method shared \
  ipv4.addresses 10.42.0.1/24 \
  ipv6.method disabled
sudo nmcli connection up "$HOTSPOT_CONNECTION" >/dev/null

# Advertise raspberrypi.local on the newly-created network when Avahi exists.
if command -v systemctl >/dev/null 2>&1 \
    && ! systemctl is-active --quiet avahi-daemon; then
  sudo systemctl start avahi-daemon || true
fi

printf '\nConnect another device using:\n'
printf '  Wi-Fi name:     %s\n' "$HOTSPOT_SSID"
printf '  Wi-Fi password: %s\n' "$HOTSPOT_PASSWORD"
if [[ "$PORT" == 80 ]]; then
  printf '  Web address:    http://10.42.0.1/\n'
  printf '  Alternate:      http://%s/\n' "$TWIN_DOMAIN"
else
  printf '  Web address:    http://10.42.0.1:%s/\n' "$PORT"
  printf '  Alternate:      http://%s:%s/\n' "$TWIN_DOMAIN" "$PORT"
fi

printf '\nLeave this command running. Press Ctrl+C to stop the site.\n\n'

if [[ "$USE_DOCKER" == true ]]; then
  "${DOCKER[@]}" run --rm --init \
    --name "$CONTAINER_NAME" \
    --restart no \
    --stop-timeout 10 \
    --env CAPTIVE_PORTAL_URL=http://10.42.0.1/ \
    --publish "0.0.0.0:${PORT}:8000" \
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
  CAPTIVE_PORTAL_URL=http://10.42.0.1/ \
    python3 pysim/server.py --host 0.0.0.0 --port "$PORT"
fi
