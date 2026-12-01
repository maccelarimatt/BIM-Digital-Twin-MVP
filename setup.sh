#!/usr/bin/env bash
# One-shot dependency installer for the electronics-lab digital twin.
#
# Installs everything needed to either:
#   - run the hosted demo:        ./run.sh
#   - develop locally:            python pysim/server.py  +  cd frontend && npm run dev
#
# Usage:
#   ./setup.sh              # Node, npm deps, NetworkManager, I2C + camera, OpenCV,
#                           # mosquitto + paho-mqtt for the smart plugs and VLC room
#
# Requires a Debian/Raspberry Pi OS-family system (apt-get) and sudo.

set -Eeuo pipefail

readonly REPO_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
readonly NODE_MAJOR=22

for arg in "$@"; do
  case "$arg" in
    --no-docker) ;;  # accepted for older instructions; there is no Docker any more
    -h|--help)
      sed -n '2,11p' "${BASH_SOURCE[0]}"
      exit 0
      ;;
    *)
      printf 'Unknown option: %s\n' "$arg" >&2
      exit 1
      ;;
  esac
done

die() {
  printf 'Error: %s\n' "$*" >&2
  exit 1
}

command -v apt-get >/dev/null 2>&1 || die \
  "This script supports Debian/Raspberry Pi OS (apt-get) only."
command -v sudo >/dev/null 2>&1 || die "sudo is required."

cd "$REPO_DIR"

printf '==> Updating package lists\n'
sudo apt-get update -qq

printf '\n==> Installing base packages (curl, ca-certificates, git, python3, numpy, OpenCV, NetworkManager)\n'
sudo apt-get install -y --no-install-recommends \
  curl \
  ca-certificates \
  gnupg \
  git \
  python3 \
  python3-numpy \
  python3-opencv \
  network-manager

printf '\n==> Checking Node.js (need >= %s, for the frontend build)\n' "$NODE_MAJOR"
current_node_major=0
if command -v node >/dev/null 2>&1; then
  current_node_major="$(node --version | sed -E 's/^v([0-9]+).*/\1/')"
fi
if (( current_node_major < NODE_MAJOR )); then
  printf '    Installing Node.js %s.x via NodeSource...\n' "$NODE_MAJOR"
  curl -fsSL "https://deb.nodesource.com/setup_${NODE_MAJOR}.x" | sudo -E bash -
  sudo apt-get install -y nodejs
else
  printf '    Node.js %s already satisfies requirement, skipping.\n' "$(node --version)"
fi

printf '\n==> Setting up sensor hardware access (BME280 over I2C, Pi camera)\n'
if apt-cache show python3-picamera2 >/dev/null 2>&1; then
  sudo apt-get install -y --no-install-recommends python3-picamera2 i2c-tools
else
  printf '    python3-picamera2 is not in this apt source (not Raspberry Pi OS?); skipping camera support.\n'
  sudo apt-get install -y --no-install-recommends i2c-tools
fi
target_user="${SUDO_USER:-$USER}"
for grp in i2c video; do
  if getent group "$grp" >/dev/null && ! id -nG "$target_user" | grep -qw "$grp"; then
    sudo usermod -aG "$grp" "$target_user"
    printf '    Added %s to the %s group (log out/in for it to take effect).\n' "$target_user" "$grp"
  fi
done
needs_reboot=false
if command -v raspi-config >/dev/null 2>&1 && [[ ! -e /dev/i2c-1 ]]; then
  sudo raspi-config nonint do_i2c 0
  needs_reboot=true
  printf '    Enabled I2C. A reboot is required before the sensor appears.\n'
fi

printf '\n==> Installing smart-plug and VLC room support (mosquitto broker, paho-mqtt, iw)\n'
sudo apt-get install -y --no-install-recommends mosquitto mosquitto-clients python3-paho-mqtt iw
# run.sh starts its own broker bound to the hotspot, so the packaged
# service is not needed.
if command -v systemctl >/dev/null 2>&1; then
  sudo systemctl disable --now mosquitto >/dev/null 2>&1 || true
fi

printf '\n==> Installing frontend npm dependencies\n'
(cd frontend && npm install --no-audit --no-fund)

printf '\n==> Done.\n'
if [[ "$needs_reboot" == true ]]; then
  printf 'Reboot now (sudo reboot) so I2C is enabled for the BME280.\n'
fi
printf 'Host the twin on this Pi (live sensors, smart plugs and VLC room):   ./run.sh\n'
printf 'Or develop locally:\n'
printf '  python3 pysim/server.py           # terminal 1\n'
printf '  cd frontend && npm run dev        # terminal 2\n'
