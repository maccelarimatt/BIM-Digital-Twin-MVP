"""
The VLC room's power chain, worked out from its smart plugs.

The room's desk equipment is fed in sequence, each link on a smart plug of
its own (allocation targets in plugs.AREA_DEVICES):

    mains floor socket (outside the room's west tarp)
      └─ UPS
           ├─ PC
           └─ monitor

A Tasmota plug is powered from the socket it sits in, so a plug that is
reporting proves power reaches it, and one that drops off the broker
(its last will says "Offline", about 45 s after it loses power) has lost
power or Wi-Fi. Reading the plugs along the chain tells the two apart
where it can:

  - Mains plug offline or switched off: the UPS has no mains. If the UPS's
    plug, or the PC's or monitor's, still reports, the UPS is on battery.
  - UPS plug offline while the mains is on: the UPS's output is lost, and
    the PC and monitor with it, unless their plugs still report, in which
    case only the UPS's plug has dropped out.
  - PC or monitor plug offline while the UPS supplies power: that plug
    itself has dropped out.

The result rides along with /api/plugs (frontend/src/data/powerChain.ts
reads it) and in the assistant's snapshot. Alerts carry the time they
were first seen, and every change is logged.
"""

from __future__ import annotations

import logging
import threading
from datetime import datetime, timezone

logger = logging.getLogger("pysim.power_chain")

MAINS = "vlc_mains"
UPS = "vlc_ups"
PC = "vlc_pc"
MONITOR = "vlc_monitor"

# Each link and what feeds it. Mirrors frontend/src/data/workstations.ts.
NODES = (
    {"id": MAINS, "label": "Main power socket", "fed_by": None},
    {"id": UPS, "label": "UPS", "fed_by": MAINS},
    {"id": PC, "label": "PC", "fed_by": UPS},
    {"id": MONITOR, "label": "Monitor", "fed_by": UPS},
)
LOADS = (PC, MONITOR)


def _plug_state(plug: dict | None, allocated: bool) -> str:
    """'none' (no plug allocated), 'offline', 'on' or 'off'."""
    if not allocated:
        return "none"
    if plug is None or not plug.get("online"):
        return "offline"
    return "off" if plug.get("power") == "OFF" else "on"


def evaluate(plugs: list[dict], stations: dict[str, str]) -> dict:
    """Each link's supply, and any alerts, from the plugs as reported."""
    by_topic = {p["topic"]: p for p in plugs}
    state = {n["id"]: _plug_state(by_topic.get(stations.get(n["id"], "")), n["id"] in stations)
             for n in NODES}
    loads_reporting = [x for x in LOADS if state[x] in ("on", "off")]
    loads_offline = [x for x in LOADS if state[x] == "offline"]
    nodes: dict[str, dict] = {}
    alerts: list[dict] = []

    def node(node_id: str, supply: str, output: bool | None, summary: str) -> None:
        # supply: what reaches the device itself: "mains", "battery", "none"
        # or "unknown". output: whether this link passes power on.
        nodes[node_id] = {"plug": state[node_id], "supply": supply,
                          "output": output, "summary": summary}

    def alert(key: str, level: str, text: str) -> None:
        alerts.append({"key": key, "level": level, "text": text})

    # Mains: the plug in the floor socket outside the room.
    m = state[MAINS]
    if m == "on":
        node(MAINS, "mains", True, "Mains on")
    elif m == "off":
        node(MAINS, "mains", False, "Switched off at its plug: the UPS gets no mains")
    elif m == "offline":
        node(MAINS, "none", False, "No mains power (its plug stopped reporting)")
    else:
        node(MAINS, "unknown", None, "No plug allocated")
    mains_out = nodes[MAINS]["output"]

    # UPS: its plug sits on the UPS's output, so it reports on battery too.
    u = state[UPS]
    battery = mains_out is False
    if u == "on":
        node(UPS, "battery" if battery else "mains" if mains_out else "unknown", True,
             "On battery: no mains" if battery else "On mains" if mains_out
             else "Supplying power (mains not monitored)")
    elif u == "off":
        node(UPS, "battery" if battery else "mains" if mains_out else "unknown", False,
             "Output switched off at its plug: the PC and monitor have no power")
    elif u == "offline":
        if loads_reporting:
            node(UPS, "battery" if battery else "mains" if mains_out else "unknown", True,
                 "Its plug stopped reporting, but the PC and monitor still have power")
        elif battery:
            node(UPS, "none", False,
                 "No output: no mains and the UPS is not supplying (battery flat or UPS off?)")
        else:
            node(UPS, "mains" if mains_out else "unknown", False,
                 "Output lost: the PC and monitor have no power"
                 + (", though the mains is on" if mains_out else ""))
    else:
        if loads_reporting:
            node(UPS, "battery" if battery else "mains" if mains_out else "unknown", True,
                 "No plug allocated; it is supplying the PC and monitor")
        else:
            node(UPS, "unknown", None, "No plug allocated")
    ups_out = nodes[UPS]["output"]
    ups_supply = nodes[UPS]["supply"]
    on_battery = ups_out is True and battery

    # PC and monitor, each on its own plug from the UPS.
    for load in LOADS:
        s = state[load]
        fed = ("battery" if on_battery else "mains" if ups_out and mains_out
               else "unknown") if ups_out is not False else "none"
        if s == "on":
            node(load, "battery" if on_battery else fed if fed != "none" else "unknown", True,
                 "On UPS battery" if on_battery else "Powered")
        elif s == "off":
            node(load, fed, False, "Switched off at its plug")
        elif s == "offline":
            if ups_out is False:
                node(load, "none", False, "No power from the UPS")
            elif ups_out is True:
                node(load, fed, None, "Its plug stopped reporting (the UPS is supplying power)")
            else:
                node(load, "unknown", None, "Plug offline")
        else:
            node(load, fed, None, "No plug allocated")

    # Alerts, most serious first.
    if mains_out is False and ups_out is False and u != "off":
        alert("blackout", "critical",
              "No power in the VLC room: the mains is "
              + ("switched off" if m == "off" else "lost")
              + " and the UPS is not supplying the PC and monitor.")
    elif m == "offline":
        alert("mains_lost", "warning",
              "Mains power lost in the VLC room. "
              + ("The UPS is on battery, still powering the PC and monitor."
                 if ups_out else "Check the UPS: its output is not monitored."))
    elif m == "off":
        alert("mains_off", "warning",
              "The VLC room's mains plug is switched off. "
              + ("The UPS is on battery." if ups_out else ""))
    if ups_out is False and mains_out is not False and u == "offline":
        alert("ups_output_lost", "critical",
              "UPS output lost in the VLC room: the PC and monitor have no power"
              + (", though the mains is still on." if mains_out else "."))
    if u == "off":
        alert("ups_off", "warning",
              "The VLC room's UPS plug is switched off: the PC and monitor have no power.")
    if u == "offline" and loads_reporting:
        alert("ups_plug", "info",
              "The UPS's smart plug is not reporting, but the PC and monitor still have power.")
    for load in loads_offline:
        if ups_out is True:
            label = next(n["label"] for n in NODES if n["id"] == load)
            alert(f"{load}_plug", "info",
                  f"The {label}'s smart plug is not reporting, though the UPS is supplying power.")

    return {
        "nodes": nodes,
        "alerts": [a for a in alerts if a["text"].strip()],
        "mode": ("unmonitored" if all(state[n["id"]] == "none" for n in NODES)
                 else "blackout" if mains_out is False and ups_out is False
                 else "battery" if on_battery
                 else "ups_lost" if ups_out is False
                 else "mains" if mains_out
                 else "unknown"),
        "ups_supply": ups_supply,
    }


class Tracker:
    """Stamps each alert with when it was first seen and logs changes."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._since: dict[str, str] = {}

    def stamp(self, result: dict) -> dict:
        now = datetime.now(timezone.utc).isoformat(timespec="seconds")
        with self._lock:
            current = {a["key"]: a for a in result["alerts"]}
            for key, a in current.items():
                if key not in self._since:
                    self._since[key] = now
                    log = logger.warning if a["level"] != "info" else logger.info
                    log("Power alert: %s", a["text"])
            for key in [k for k in self._since if k not in current]:
                del self._since[key]
                logger.info("Power alert cleared: %s", key)
            for a in result["alerts"]:
                a["since"] = self._since[a["key"]]
        return result


tracker = Tracker()
