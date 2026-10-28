#!/usr/bin/env bash
# Start the digital twin automatically whenever the Raspberry Pi boots, and
# stop it cleanly (hotspot removed, Wi-Fi band restored) when the Pi shuts down.
#
# Usage:
#   ./autostart.sh enable [--now] [run.sh options]
#                           # install the bidvest-twin boot service; run.sh
#                           # options default to --no-docker (live sensors and
#                           # plugs). --now also starts it immediately.
#   ./autostart.sh disable  # stop the service and remove it from boot
#   ./autostart.sh status   # show whether it is running, plus recent log lines
#
# Settings that run.sh reads from the environment (PORT, HOTSPOT_SSID,
# HOTSPOT_PASSWORD, HOTSPOT_EXTRA_ADDRESS, HOTSPOT_PIN_CLIENT, WIFI_INTERFACE, TWIN_DOMAIN) are saved into the service
# when set while running `enable`.
#
# Follow the live log with: journalctl -u bidvest-twin -f

set -Eeuo pipefail

readonly REPO_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
readonly SERVICE_NAME=bidvest-twin
readonly UNIT_FILE="/etc/systemd/system/$SERVICE_NAME.service"
readonly SUDOERS_FILE="/etc/sudoers.d/$SERVICE_NAME"
readonly SETTINGS=(PORT HOTSPOT_SSID HOTSPOT_PASSWORD HOTSPOT_EXTRA_ADDRESS HOTSPOT_PIN_CLIENT WIFI_INTERFACE TWIN_DOMAIN)

die() {
  printf 'Error: %s\n' "$*" >&2
  exit 1
}

usage() {
  sed -n '2,17p' "${BASH_SOURCE[0]}"
}

# Quote a value for a systemd Environment= line.
systemd_quote() {
  local v=${1//\\/\\\\}
  v=${v//\"/\\\"}
  v=${v//%/%%}
  printf '"%s"' "$v"
}

enable_service() {
  local start_now=false run_args=() arg
  for arg in "$@"; do
    case "$arg" in
      --now) start_now=true ;;
      --no-docker|--no-hotspot) run_args+=("$arg") ;;
      *) die "Unknown option: $arg" ;;
    esac
  done
  (( ${#run_args[@]} )) || run_args=(--no-docker)

  command -v systemctl >/dev/null 2>&1 || die "systemd is required."
  (( EUID != 0 )) || die "Run this as your normal user (not with sudo); the site runs as that user."
  # sudoers needs special characters escaped; refuse rather than guess.
  [[ "$REPO_DIR" =~ ^[A-Za-z0-9/._-]+$ ]] || die \
    "The repository path ($REPO_DIR) must not contain spaces or special characters."

  local user=$USER docker_deps="" env_lines="" name
  if [[ " ${run_args[*]} " != *" --no-docker "* ]]; then
    docker_deps=$'\nWants=docker.service\nAfter=docker.service'
  fi
  for name in "${SETTINGS[@]}"; do
    [[ -n "${!name:-}" ]] && env_lines+=$'\n'"Environment=$(systemd_quote "$name=${!name}")"
  done

  sudo -v || die "Administrator access is required to install the boot service."

  printf 'Installing %s...\n' "$UNIT_FILE"
  sudo tee "$UNIT_FILE" >/dev/null <<EOF
# Installed by $REPO_DIR/autostart.sh -- re-run it to change, or
# \`./autostart.sh disable\` to remove.
[Unit]
Description=Bidvest digital twin (hotspot, smart-plug broker and web server)
# Wait for the usual Wi-Fi so the hotspot can share its channel. Stopping is
# the reverse order, so the hotspot is torn down while NetworkManager is up.
Wants=network-online.target
After=network-online.target NetworkManager.service avahi-daemon.service$docker_deps

[Service]
Type=simple
# run.sh does the radio work as root and runs the build and web server as
# this user.
Environment=TWIN_USER=$user$env_lines
WorkingDirectory=$REPO_DIR
ExecStart=$REPO_DIR/run.sh ${run_args[*]}
SyslogIdentifier=$SERVICE_NAME
# SIGTERM reaches every process: the web server releases the camera, then
# run.sh's exit trap removes the hotspot and restores the Wi-Fi band. Give
# that time before anything is killed.
KillMode=control-group
TimeoutStopSec=120
# If the hotspot or server fails (e.g. Wi-Fi not ready yet), try again.
Restart=on-failure
RestartSec=30

[Install]
WantedBy=multi-user.target
EOF

  # The web server (running as $user) joins a new plug's setup network via
  # `sudo -n hotspot/radio.sh`; at boot there is no interactive sudo ticket.
  local tmp
  tmp="$(mktemp)"
  printf '# Installed by %s/autostart.sh: lets the twin web server manage the Wi-Fi radio.\n%s ALL=(root) NOPASSWD: %s/hotspot/radio.sh\n' \
    "$REPO_DIR" "$user" "$REPO_DIR" > "$tmp"
  if ! sudo visudo -cqf "$tmp"; then
    rm -f "$tmp"
    die "Generated sudoers rule failed validation; nothing was changed in /etc/sudoers.d."
  fi
  sudo install -m 0440 -o root -g root "$tmp" "$SUDOERS_FILE"
  rm -f "$tmp"

  sudo systemctl daemon-reload
  sudo systemctl enable "$SERVICE_NAME" >/dev/null
  printf 'The digital twin will now start at every boot (run.sh %s).\n' "${run_args[*]}"

  if [[ "$start_now" == true ]]; then
    printf 'Starting it now...\n'
    sudo systemctl restart "$SERVICE_NAME"
    printf 'Started. Follow the log with: journalctl -u %s -f\n' "$SERVICE_NAME"
  else
    printf 'Start it now without rebooting: sudo systemctl start %s\n' "$SERVICE_NAME"
  fi
}

disable_service() {
  sudo -v || die "Administrator access is required to remove the boot service."
  if [[ -f "$UNIT_FILE" ]]; then
    printf 'Stopping the digital twin and removing it from boot...\n'
    sudo systemctl disable --now "$SERVICE_NAME" >/dev/null 2>&1 || true
    sudo rm -f "$UNIT_FILE"
    sudo systemctl daemon-reload
  fi
  sudo rm -f "$SUDOERS_FILE"
  printf 'Done. The twin no longer starts at boot; ./run.sh still works by hand.\n'
}

case "${1:-}" in
  enable) shift; enable_service "$@" ;;
  disable) disable_service ;;
  status)
    systemctl status --no-pager "$SERVICE_NAME" || true
    ;;
  -h|--help) usage ;;
  *) usage; exit 1 ;;
esac
