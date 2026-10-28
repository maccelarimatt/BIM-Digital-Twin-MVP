#!/usr/bin/env bash
# One-shot dependency installer for the apartment digital twin.
#
# Installs everything needed to either:
#   - run the hosted demo:        ./run.sh
#   - develop locally:            python pysim/server.py  +  cd frontend && npm run dev
#
# Usage:
#   ./setup.sh              # Node, npm deps, Docker, NetworkManager, I2C + camera,
#                           # mosquitto + paho-mqtt for the smart plugs
#   ./setup.sh --no-docker  # skip Docker (only needed by ./run.sh)
#   ./setup.sh --iot        # also set up the iot/ MQTT pipeline skeleton
#
# Requires a Debian/Raspberry Pi OS-family system (apt-get) and sudo.

set -Eeuo pipefail

readonly REPO_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
readonly NODE_MAJOR=22

install_docker=true
install_iot=false

for arg in "$@"; do
  case "$arg" in
    --no-docker) install_docker=false ;;
    --iot) install_iot=true ;;
    -h|--help)
      sed -n '2,14p' "${BASH_SOURCE[0]}"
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
  python3-venv \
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

printf '\n==> Installing smart-plug support (mosquitto broker, paho-mqtt, iw)\n'
sudo apt-get install -y --no-install-recommends mosquitto python3-paho-mqtt iw
# run.sh starts its own broker bound to the hotspot, so the packaged
# service is not needed.
if command -v systemctl >/dev/null 2>&1; then
  sudo systemctl disable --now mosquitto >/dev/null 2>&1 || true
fi

if [[ "$install_docker" == true ]]; then
  printf '\n==> Checking Docker (needed by ./run.sh)\n'
  if command -v docker >/dev/null 2>&1; then
    printf '    Docker already installed, skipping.\n'
  else
    printf '    Installing Docker via get.docker.com...\n'
    curl -fsSL https://get.docker.com | sh
    if [[ -n "${SUDO_USER:-${USER:-}}" ]]; then
      sudo usermod -aG docker "${SUDO_USER:-$USER}"
      printf '    Added %s to the docker group (log out/in for it to take effect).\n' \
        "${SUDO_USER:-$USER}"
    fi
  fi
else
  printf '\n==> Skipping Docker install (--no-docker)\n'
fi

printf '\n==> Installing frontend npm dependencies\n'
(cd frontend && npm install --no-audit --no-fund)

if [[ "$install_iot" == true ]]; then
  printf '\n==> Setting up the iot/ MQTT pipeline skeleton (--iot)\n'
  sudo apt-get install -y --no-install-recommends mosquitto mosquitto-clients
  python3 -m venv iot/.venv
  iot/.venv/bin/pip install --upgrade pip --quiet
  iot/.venv/bin/pip install -r iot/normaliser/requirements.txt
  printf '    iot/.venv created. Activate with: source iot/.venv/bin/activate\n'
fi

printf '\n==> Done.\n'
if [[ "$needs_reboot" == true ]]; then
  printf 'Reboot now (sudo reboot) so I2C is enabled for the BME280.\n'
fi
printf 'Host the demo on this Pi with live sensors and smart plugs:   ./run.sh --no-docker\n'
printf 'Host the demo in Docker (no hardware access):   ./run.sh\n'
printf 'Or develop locally:\n'
printf '  python3 pysim/server.py           # terminal 1\n'
printf '  cd frontend && npm run dev        # terminal 2\n'
