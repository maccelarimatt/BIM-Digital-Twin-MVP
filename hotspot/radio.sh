#!/usr/bin/env bash
# Wi-Fi radio helper for run.sh and the smart-plug setup flow. Runs as root.
#
# The lab network (hotspot, plugs, broker, web app) is kept entirely separate
# from the building Wi-Fi: the Pi only stays on that network so its operator
# has internet. An nftables table drops all forwarding between the hotspot
# and any other interface, overriding the NAT NetworkManager's shared mode
# would otherwise provide.
#
# The Pi's single Wi-Fi chip can be a client on the building network (wlan0)
# and host the lab hotspot (uap0) at the same time, provided both use one
# channel. The Tasmota plugs are 2.4 GHz-only, so wlan0 is held on 2.4 GHz
# while the hotspot runs; the Pi stays on its usual network throughout.
#
# Usage: radio.sh <command>
#   band-lock     pin wlan0's current connection to 2.4 GHz (one brief reconnect)
#   band-restore  undo band-lock
#   ap-up         create uap0 and start the hotspot on wlan0's channel
#   ap-down       stop the hotspot and remove uap0
#   isolate       (re)apply the firewall separating the hotspot from other networks
#   join <ssid>   pause the hotspot and move wlan0 onto a plug's open setup
#                 network (the Pi leaves its usual Wi-Fi for about 30 s)
#   leave         leave the plug's setup network, reconnect wlan0's usual
#                 network and restart the hotspot
#   teardown      leave + ap-down + band-restore (run.sh's exit path)
#
# Settings come from the environment, or from $STATE_DIR/hotspot.env, which
# run.sh writes so the web server can call `sudo -n radio.sh join ...` without
# repeating them.

set -Eeuo pipefail

readonly STATE_DIR=/run/bidvest-twin
# shellcheck source=/dev/null
[[ -r "$STATE_DIR/hotspot.env" ]] && source "$STATE_DIR/hotspot.env"

readonly WIFI_INTERFACE="${WIFI_INTERFACE:-wlan0}"
readonly AP_INTERFACE="${AP_INTERFACE:-uap0}"
readonly HOTSPOT_CONNECTION="${HOTSPOT_CONNECTION:-bidvest-twin-hotspot}"
readonly SETUP_CONNECTION="bidvest-twin-plug-setup"
readonly NFT_TABLE="bidvest_twin_isolation"
readonly HOTSPOT_SSID="${HOTSPOT_SSID:-BidvestTwinLab}"
readonly HOTSPOT_PASSWORD="${HOTSPOT_PASSWORD:-BidvestTwin}"
readonly HOTSPOT_ADDRESS="${HOTSPOT_ADDRESS:-10.42.0.1}"
# Optional second address on the hotspot interface (CIDR), for a device with
# a fixed address from another network, e.g. 192.168.1.1/24 for one set to
# 192.168.1.x. Nothing in the twin needs it: the VLC boards and camera use DHCP.
readonly HOTSPOT_EXTRA_ADDRESS="${HOTSPOT_EXTRA_ADDRESS:-}"
# Set to 1 to hold the client on its current access point while the hotspot
# runs (see pin_access_point). Off by default; worth turning on while the VLC
# room's receivers stream, since a roam briefly cuts off the hotspot.
readonly HOTSPOT_PIN_CLIENT="${HOTSPOT_PIN_CLIENT:-0}"

die() {
  printf 'Error: %s\n' "$*" >&2
  exit 1
}

iface_exists() { iw dev "$1" info >/dev/null 2>&1; }

# Locally-administered MAC derived from wlan0's, so each virtual interface is
# unique on air but stable across runs.
derived_mac() {
  local base first
  base="$(cat "/sys/class/net/$WIFI_INTERFACE/address")"
  first=$(( (16#${base%%:*} | 0x02) ^ $1 ))
  printf '%02x:%s' "$first" "${base#*:}"
}

# Frequency (MHz) wlan0 is associated on, or empty when not connected.
client_freq() {
  iw dev "$WIFI_INTERFACE" link 2>/dev/null | awk '/freq:/ { print int($2); exit }'
}

client_channel() {
  iw dev "$WIFI_INTERFACE" info 2>/dev/null | awk '/channel/ { print $2; exit }'
}

client_connection() {
  nmcli -g GENERAL.CONNECTION device show "$WIFI_INTERFACE" 2>/dev/null || true
}

# Create a virtual interface on wlan0's radio and hand it to NetworkManager
# without letting NM autoconnect some saved profile onto it.
add_iface() {
  local name=$1 type=$2 mac=$3
  if ! iface_exists "$name"; then
    # Some firmware rejects a chosen address; it then picks its own.
    iw dev "$WIFI_INTERFACE" interface add "$name" type "$type" addr "$mac" 2>/dev/null \
      || iw dev "$WIFI_INTERFACE" interface add "$name" type "$type"
  fi
  for _ in $(seq 20); do
    nmcli -t -f DEVICE device | grep -qx "$name" && break
    sleep 0.25
  done
  nmcli device set "$name" autoconnect no managed yes
}

# Wait while wlan0 is mid-(re)connection, e.g. after uap0 was removed,
# which briefly knocks the client off its network.
wait_client_settled() {
  local state
  for _ in $(seq 60); do
    state="$(nmcli -g GENERAL.STATE device show "$WIFI_INTERFACE" 2>/dev/null)"
    [[ "$state" =~ ^(100|30|20) ]] && return 0
    sleep 0.5
  done
}

band_lock() {
  local con
  wait_client_settled
  con="$(client_connection)"
  [[ -n "$con" ]] || { printf 'Wi-Fi client not connected; no band lock needed.\n'; return; }

  # Pin the profile even when already on 2.4 GHz: any later reconnect
  # (after plug setup, or a roam) would otherwise be free to pick 5 GHz.
  # --temporary keeps the pin in memory only, so a power cut (which skips
  # band-restore and wipes $STATE_DIR) cannot leave it saved on disk.
  install -d -m 0755 "$STATE_DIR"
  if [[ ! -f "$STATE_DIR/band-lock" ]]; then
    printf '%s\n%s\n%s\n' "$con" "$(nmcli -g 802-11-wireless.band connection show "$con")" \
      "$(nmcli -g 802-11-wireless.bssid connection show "$con" | sed 's/\\:/:/g')" \
      > "$STATE_DIR/band-lock"
  fi
  nmcli connection modify --temporary "$con" 802-11-wireless.band bg
  lock_sibling_profiles "$con"

  local freq
  freq="$(client_freq)"
  if [[ -n "$freq" ]] && (( freq < 3000 )); then
    pin_access_point "$con"
    return 0
  fi
  printf 'Moving "%s" to its 2.4 GHz access point (a brief reconnect)...\n' "$con"
  # With an AP on the radio the firmware stays pinned to the current
  # channel and cannot even scan for 2.4 GHz access points, so drop the AP
  # and reset the firmware first; ap_up recreates it afterwards. Reset even
  # when uap0 is already gone: deleting it (teardown, a previous run) does
  # not take the firmware out of AP mode, and a stuck radio fails the
  # 2.4 GHz join with "ssid-not-found".
  if iface_exists "$AP_INTERFACE"; then
    ap_down
  fi
  reset_radio
  nmcli device wifi rescan ifname "$WIFI_INTERFACE" >/dev/null 2>&1 || true
  sleep 4
  if ! nmcli --wait 40 connection up "$con" >/dev/null && ! join_other_access_point "$con"; then
    band_restore
    nmcli --wait 60 connection up "$con" >/dev/null || true
    die "\"$con\" has no reachable 2.4 GHz access point; the plugs cannot use a 5 GHz hotspot."
  fi
  pin_access_point "$con"
}

# Every other saved Wi-Fi network ("Wits 1" next to "Wits", eduroam, ...):
# when the locked one drops (the Wits access points do, now and then),
# NetworkManager falls back to another, and an unlocked one joins 5 GHz and
# drags the hotspot along, cutting off every plug, board and the camera.
# Pin them all to 2.4 GHz too, temporarily, noting their bands for
# band_restore.
lock_sibling_profiles() {
  local con=$1 name
  while IFS= read -r name; do
    [[ -n "$name" && "$name" != "$con" && "$name" != "$HOTSPOT_CONNECTION" && "$name" != "$SETUP_CONNECTION" ]] || continue
    [[ "$(nmcli -g 802-11-wireless.mode connection show "$name" 2>/dev/null)" != "ap" ]] || continue
    grep -qxF "$name" "$STATE_DIR/band-lock-siblings.names" 2>/dev/null && continue
    printf '%s\n' "$name" >> "$STATE_DIR/band-lock-siblings.names"
    printf '%s\n' "$(nmcli -g 802-11-wireless.band connection show "$name")" >> "$STATE_DIR/band-lock-siblings.bands"
    nmcli connection modify --temporary "$name" 802-11-wireless.band bg
  done < <(nmcli -g NAME,TYPE connection show | awk -F: '$2 == "802-11-wireless" { print $1 }')
}

# The client network's 2.4 GHz access points, strongest first (BSSIDs).
access_points_24() {
  local ssid=$1 line
  nmcli -t -f FREQ,SIGNAL,BSSID,SSID device wifi list ifname "$WIFI_INTERFACE" 2>/dev/null \
    | while IFS= read -r line; do
        [[ "$line" =~ ^([0-9]+)\ MHz:([0-9]+):(([0-9A-Fa-f]|\\:)+):(.*)$ ]] || continue
        (( BASH_REMATCH[1] < 3000 )) || continue
        [[ "${BASH_REMATCH[5]//\\:/:}" == "$ssid" ]] || continue
        printf '%s %s\n' "${BASH_REMATCH[2]}" "${BASH_REMATCH[3]//\\:/:}"
      done | sort -rn | awk '{ print $2 }'
}

# Some access points steer dual-band clients to 5 GHz by refusing them on
# 2.4 GHz, so the strongest 2.4 GHz access point can turn the Pi away
# (Wits: status 16 rejects). Try each of the network's 2.4 GHz access points
# in turn, strongest first. The BSSID pin used for this stays only when the
# client is meant to be held (HOTSPOT_PIN_CLIENT=1); band_restore puts the
# saved one back either way.
join_other_access_point() {
  local con=$1 ssid bssid
  ssid="$(nmcli -g 802-11-wireless.ssid connection show "$con")"
  nmcli device wifi rescan ifname "$WIFI_INTERFACE" >/dev/null 2>&1 || true
  sleep 4
  for bssid in $(access_points_24 "$ssid"); do
    printf 'Trying "%s" access point %s...\n' "$ssid" "$bssid"
    nmcli connection modify --temporary "$con" 802-11-wireless.bssid "$bssid"
    if nmcli --wait 30 connection up "$con" >/dev/null; then
      [[ "$HOTSPOT_PIN_CLIENT" == 1 ]] \
        || nmcli connection modify --temporary "$con" 802-11-wireless.bssid ""
      return 0
    fi
  done
  return 1
}

# Hold the client on the access point it is using while the hotspot runs.
# A roam moves the shared radio to another channel, and the background scans
# NetworkManager runs to find roaming candidates take it off-channel; either
# leaves the hotspot listing its clients but passing no traffic. With a BSSID
# set, NetworkManager neither roams nor background-scans. Temporary, like the
# band pin, and undone by band_restore.
pin_access_point() {
  local con=$1 bssid current
  [[ "$HOTSPOT_PIN_CLIENT" == 1 ]] || return 0
  bssid="$(iw dev "$WIFI_INTERFACE" link 2>/dev/null | awk '/^Connected to/ { print toupper($3); exit }')"
  [[ -n "$bssid" ]] || return 0
  current="$(nmcli -g 802-11-wireless.bssid connection show "$con" | sed 's/\\:/:/g')"
  [[ "${current^^}" == "$bssid" ]] && return 0
  nmcli connection modify --temporary "$con" 802-11-wireless.bssid "$bssid"
  # The pin takes effect on (re)activation. Reconnecting to the same access
  # point is brief and keeps the channel; with the hotspot already up it
  # waits for the next reconnect instead, rather than disturb it.
  if ! iface_exists "$AP_INTERFACE"; then
    printf 'Holding "%s" on access point %s while the hotspot runs (a brief reconnect)...\n' "$con" "$bssid"
    nmcli --wait 60 connection up "$con" >/dev/null || true
  fi
}

band_restore() {
  [[ -f "$STATE_DIR/band-lock" ]] || return 0
  local con band bssid=""
  { read -r con; read -r band; read -r bssid || true; } < "$STATE_DIR/band-lock"
  # Only the saved profile changes; the live link is left alone, so the Pi
  # stays connected and returns to 5 GHz the next time it reconnects.
  nmcli connection modify "$con" 802-11-wireless.band "$band" \
    802-11-wireless.bssid "$bssid" 2>/dev/null || true
  rm -f "$STATE_DIR/band-lock"
  if [[ -f "$STATE_DIR/band-lock-siblings.names" ]]; then
    local name sibling_band
    while IFS= read -r name && IFS= read -r sibling_band <&3; do
      nmcli connection modify --temporary "$name" 802-11-wireless.band "$sibling_band" 2>/dev/null || true
    done < "$STATE_DIR/band-lock-siblings.names" 3< "$STATE_DIR/band-lock-siblings.bands"
    rm -f "$STATE_DIR/band-lock-siblings.names" "$STATE_DIR/band-lock-siblings.bands"
  fi
}

isolate() {
  local subnet="${HOTSPOT_ADDRESS%.*}.0/24"
  nft delete table inet "$NFT_TABLE" 2>/dev/null || true
  # Priority -10 runs before NetworkManager's accept rules; a drop is final.
  nft -f - <<EOF
table inet $NFT_TABLE {
  chain forward {
    type filter hook forward priority -10; policy accept;
    iifname "$AP_INTERFACE" oifname != "$AP_INTERFACE" drop
    oifname "$AP_INTERFACE" iifname != "$AP_INTERFACE" drop
  }
  chain input {
    type filter hook input priority -10; policy accept;
    iifname != { "$AP_INTERFACE", "lo" } ip daddr $subnet drop
  }
}
EOF
}

ap_up() {
  local freq channel
  # Always: the client must be pinned to 2.4 GHz before the AP shares its
  # channel, and a reconnect later must not be free to pick 5 GHz.
  band_lock
  # Concurrent AP + client must share the client's channel.
  channel="$(client_channel)"
  channel="${channel:-6}"

  add_iface "$AP_INTERFACE" __ap "$(derived_mac 0x04)"
  nmcli connection delete "$HOTSPOT_CONNECTION" >/dev/null 2>&1 || true
  # In memory only (save no), so nothing is left on disk after a power cut.
  nmcli connection add save no \
    type wifi \
    ifname "$AP_INTERFACE" \
    con-name "$HOTSPOT_CONNECTION" \
    autoconnect no \
    ssid "$HOTSPOT_SSID" \
    802-11-wireless.mode ap \
    802-11-wireless.band bg \
    802-11-wireless.channel "$channel" \
    wifi-sec.key-mgmt wpa-psk \
    wifi-sec.proto rsn \
    wifi-sec.pairwise ccmp \
    wifi-sec.group ccmp \
    wifi-sec.psk "$HOTSPOT_PASSWORD" \
    wifi-sec.pmf disable \
    ipv4.method shared \
    ipv4.addresses "$HOTSPOT_ADDRESS/24" \
    ipv6.method disabled >/dev/null
  isolate
  nmcli --wait 30 connection up "$HOTSPOT_CONNECTION" >/dev/null
  # Added outside NetworkManager, which serves DHCP on the first address only.
  if [[ -n "$HOTSPOT_EXTRA_ADDRESS" ]]; then
    ip addr replace "$HOTSPOT_EXTRA_ADDRESS" dev "$AP_INTERFACE"
  fi

  # The firmware moves the AP to whatever channel the client ends up on, so
  # check where it actually is: the plugs cannot see a 5 GHz hotspot.
  wait_client_settled
  freq="$(iw dev "$AP_INTERFACE" info 2>/dev/null | awk '/channel/ { gsub(/\(/, "", $3); print int($3); exit }')"
  if [[ -n "$freq" ]] && (( freq >= 3000 )); then
    die "Hotspot ended up on 5 GHz ($freq MHz) following $WIFI_INTERFACE; the plugs cannot see it."
  fi
  printf 'Hotspot "%s" up on channel %s.\n' "$HOTSPOT_SSID" "$(iw dev "$AP_INTERFACE" info | awk '/channel/ { print $2; exit }')"
}

# Removing the AP interface does not take the firmware out of AP+client
# mode (brcmf_cfg80211_stop_ap fails with -52), which keeps the client
# pinned to the old channel. Reloading the driver is the only reset.
reset_radio() {
  modprobe -r brcmfmac_cyw brcmfmac_wcc brcmfmac 2>/dev/null || modprobe -r brcmfmac
  modprobe brcmfmac
  for _ in $(seq 40); do
    [[ "$(nmcli -g GENERAL.STATE device show "$WIFI_INTERFACE" 2>/dev/null)" =~ ^(30|[4-9]0|100) ]] && return 0
    sleep 0.5
  done
  die "$WIFI_INTERFACE did not come back after reloading the Wi-Fi driver."
}

ap_down() {
  nmcli connection down "$HOTSPOT_CONNECTION" >/dev/null 2>&1 || true
  nmcli connection delete "$HOTSPOT_CONNECTION" >/dev/null 2>&1 || true
  iface_exists "$AP_INTERFACE" && iw dev "$AP_INTERFACE" del
  return 0
}

join() {
  local ssid=$1 attempt con
  [[ -n "$ssid" ]] || die "join needs the plug's setup network name."
  # The chip runs everything on one channel, and a plug's setup network sits
  # on its own channel, so wlan0 itself has to visit it: the hotspot pauses
  # and the usual Wi-Fi drops until `leave`.
  con="$(client_connection)"
  install -d -m 0755 "$STATE_DIR"
  if [[ -n "$con" && "$con" != "$SETUP_CONNECTION" ]]; then
    printf '%s\n' "$con" > "$STATE_DIR/client-connection"
  fi
  ap_down
  reset_radio
  nmcli connection delete "$SETUP_CONNECTION" >/dev/null 2>&1 || true
  # never-default + ignore-auto-dns: the setup network has no internet.
  nmcli connection add save no \
    type wifi \
    ifname "$WIFI_INTERFACE" \
    con-name "$SETUP_CONNECTION" \
    autoconnect no \
    ssid "$ssid" \
    ipv4.method auto \
    ipv4.never-default yes \
    ipv4.ignore-auto-dns yes \
    ipv6.method disabled >/dev/null
  for attempt in 1 2 3; do
    if nmcli --wait 30 connection up "$SETUP_CONNECTION" >/dev/null 2>&1; then
      ip -4 -o addr show dev "$WIFI_INTERFACE" | awk '{ print $4; exit }'
      return 0
    fi
    printf 'Attempt %s to join "%s" failed.\n' "$attempt" "$ssid" >&2
    nmcli device wifi rescan ifname "$WIFI_INTERFACE" >/dev/null 2>&1 || true
    sleep 3
  done
  leave
  die "Could not join \"$ssid\"; is the plug still in setup mode?"
}

leave() {
  local con="" status=0
  nmcli connection down "$SETUP_CONNECTION" >/dev/null 2>&1 || true
  nmcli connection delete "$SETUP_CONNECTION" >/dev/null 2>&1 || true
  [[ -f "$STATE_DIR/client-connection" ]] && read -r con < "$STATE_DIR/client-connection"
  if [[ -n "$con" ]] && [[ "$(client_connection)" != "$con" ]]; then
    local attempt
    for attempt in 1 2 3; do
      nmcli --wait 60 connection up "$con" >/dev/null 2>&1 && break
      printf 'Attempt %s to reconnect "%s" failed.\n' "$attempt" "$con" >&2
      sleep 3
    done
    [[ "$(client_connection)" == "$con" ]] || status=1
  fi
  rm -f "$STATE_DIR/client-connection"
  # The hotspot comes back even if the usual Wi-Fi did not.
  ap_up
  (( status == 0 )) || die "Could not reconnect \"$con\"; NetworkManager will keep retrying."
}

(( EUID == 0 )) || die "radio.sh must run as root."

case "${1:-}" in
  band-lock)    band_lock ;;
  band-restore) band_restore ;;
  ap-up)        ap_up ;;
  ap-down)      ap_down ;;
  isolate)      isolate ;;
  join)         join "${2:-}" ;;
  leave)        leave ;;
  teardown)
    if nmcli -t -f NAME connection show | grep -qx "$SETUP_CONNECTION"; then
      leave || true
    fi
    ap_down
    nft delete table inet "$NFT_TABLE" 2>/dev/null || true
    band_restore
    ;;
  *) sed -n '2,20p' "${BASH_SOURCE[0]}"; exit 1 ;;
esac
