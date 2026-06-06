"""
Behavioural electrical model of the apartment.

Pure logic, no I/O. Importable from anywhere; the WebSocket layer in
server.py drives it via tick() and the setter methods.

This is NOT a circuit simulator. It is an average-power model that
mirrors the Simulink reference's steady-state behaviour:

  * Each load draws its rated power when on, zero when off.
  * A circuit only delivers power if its busbar is energised.
  * Grid-busbar circuits go dark when the grid is off.
  * Essential-busbar circuits stay alive when the grid is off, drawing
    from the UPS until its SOC reaches zero, then they go dark too.
  * SOC is tracked in watt-hours (chosen over coulombs for arithmetic
    clarity at this layer); a full battery is 900 Wh, matching the
    Simulink battery's 24 V × 37.5 A·hr energy.

All time advances happen via tick(real_dt_s). The model multiplies by
`time_scale` to convert wall-clock to simulated seconds, so the same
real-time loop can run a 1× live demo or a 60× fast-forward.

The state dict returned by tick() is already in the wire format the
server publishes, modulo the surrounding "type": "state" envelope.

Ratings and circuit membership match simulation/COMPONENT_REFERENCE.md.
"""

from __future__ import annotations

from dataclasses import dataclass, field


# ---------------------------------------------------------------------------
# Static topology
# ---------------------------------------------------------------------------

# Per-load rated power (Watts). Lights are handled separately because the
# Simulink model groups them by room.
LOAD_W: dict[str, float] = {
    "load_oven":            3000.0,
    "load_geyser":          3000.0,
    "load_washing_machine": 2200.0,
    "load_fridge":           150.0,
    "load_plug_1":           150.0,
    "load_plug_2":           200.0,
    "load_plug_3":           100.0,
    "load_plug_4":            80.0,
}

# Per-room total when that room's lights are on (12 × 9 W LEDs grouped
# 6 main, 3 bedroom, 3 bathroom).
LIGHTS_GROUP_W: dict[str, float] = {
    "main":     6 * 9.0,   # 54
    "bedroom":  3 * 9.0,   # 27
    "bathroom": 3 * 9.0,   # 27
}

# Circuit -> tuple of load IDs that live on it. circuit_lights is omitted
# here because it is aggregated from LIGHTS_GROUP_W instead.
CIRCUIT_LOADS: dict[str, tuple[str, ...]] = {
    "circuit_kitchen_power":   ("load_oven",),
    "circuit_geyser":          ("load_geyser",),
    "circuit_washing_machine": ("load_washing_machine",),
    "circuit_general_plugs":   ("load_plug_1", "load_plug_2", "load_plug_3", "load_plug_4"),
    "circuit_essential":       ("load_fridge",),
}

# Display / iteration order, with the lights circuit first.
CIRCUIT_ORDER: tuple[str, ...] = (
    "circuit_lights",
    "circuit_kitchen_power",
    "circuit_washing_machine",
    "circuit_geyser",
    "circuit_general_plugs",
    "circuit_essential",
)

# Essential busbar -- these stay alive on UPS during loadshedding.
ESSENTIAL_CIRCUITS: frozenset[str] = frozenset({
    "circuit_lights",
    "circuit_general_plugs",
    "circuit_essential",
})

# UPS battery sizing. Matches Simulink: 24 V × 37.5 A·hr = 900 Wh.
UPS_CAPACITY_WH: float = 900.0

# Recharge rate when grid is on and SOC < full. 900 W => empty-to-full in
# one simulated hour. Documented as an assumption in pysim/README.md.
UPS_RECHARGE_W: float = 900.0


# ---------------------------------------------------------------------------
# Model
# ---------------------------------------------------------------------------

@dataclass
class ApartmentModel:
    """In-memory state of one apartment's electrical system."""

    grid_on: bool = True
    ups_soc_wh: float = UPS_CAPACITY_WH
    time_scale: float = 1.0
    sim_time_s: float = 0.0

    # Per-load on/off. Default: only the fridge is on, matching the
    # init_parameters.m defaults in the Simulink-side scripts.
    loads_on: dict[str, bool] = field(default_factory=lambda: {
        load_id: (load_id == "load_fridge") for load_id in LOAD_W
    })

    # Per-room light group on/off.
    lights_on: dict[str, bool] = field(default_factory=lambda: {
        room: False for room in LIGHTS_GROUP_W
    })

    # ------------------------------------------------------------------
    # Setters (called from the server's command handler)
    # ------------------------------------------------------------------
    def set_grid(self, on: bool) -> None:
        self.grid_on = bool(on)

    def set_load(self, load_id: str, on: bool) -> bool:
        """Toggle an individual load. Returns False if load_id is unknown."""
        if load_id not in self.loads_on:
            return False
        self.loads_on[load_id] = bool(on)
        return True

    def set_lights(self, room: str, on: bool) -> bool:
        """Toggle a room's light group. Returns False if room is unknown."""
        if room not in self.lights_on:
            return False
        self.lights_on[room] = bool(on)
        return True

    def set_time_scale(self, factor: float) -> bool:
        """Update the simulated-time multiplier. Returns False if factor
        is not a positive finite number."""
        try:
            f = float(factor)
        except (TypeError, ValueError):
            return False
        if not (f > 0.0) or f != f:  # NaN-safe
            return False
        self.time_scale = f
        return True

    # ------------------------------------------------------------------
    # Tick
    # ------------------------------------------------------------------
    def tick(self, real_dt_s: float) -> dict:
        """Advance simulated time by `real_dt_s * time_scale` seconds,
        update the UPS, and return the state snapshot.

        Tick order:
          1. Advance the sim clock.
          2. Compute raw circuit demand from on/off state.
          3. Drain or recharge the UPS based on start-of-tick conditions,
             clamped to [0, capacity] so the integrator never overshoots.
          4. Determine end-of-tick energisation per circuit -- this is
             what the state message reports, so when the UPS depletes
             mid-tick the next published frame correctly shows essential
             circuits at 0 W with source "off".
        """
        sim_dt_s = max(0.0, real_dt_s) * self.time_scale
        self.sim_time_s += sim_dt_s

        demand = self._compute_demand()

        # UPS energy step using start-of-tick conditions.
        if not self.grid_on and self.ups_soc_wh > 0.0:
            essential_demand = sum(demand[c] for c in ESSENTIAL_CIRCUITS)
            drain_wh = essential_demand * sim_dt_s / 3600.0
            self.ups_soc_wh = max(0.0, self.ups_soc_wh - drain_wh)
        elif self.grid_on and self.ups_soc_wh < UPS_CAPACITY_WH:
            recharge_wh = UPS_RECHARGE_W * sim_dt_s / 3600.0
            self.ups_soc_wh = min(UPS_CAPACITY_WH, self.ups_soc_wh + recharge_wh)

        # End-of-tick reporting: source and delivered power both depend
        # on the (possibly just-updated) SOC.
        essential_alive = self.grid_on or self.ups_soc_wh > 0.0
        circuits: dict[str, dict] = {}
        for c in CIRCUIT_ORDER:
            if c in ESSENTIAL_CIRCUITS:
                energised = essential_alive
            else:
                energised = self.grid_on
            power = demand[c] if energised else 0.0
            circuits[c] = {
                "power_w": round(power, 1),
                "source": self._source_for(c),
            }

        return {
            "sim_time_s":       round(self.sim_time_s, 3),
            "time_scale":       self.time_scale,
            "grid_on":          self.grid_on,
            "ups_soc_percent":  round(self.ups_soc_wh / UPS_CAPACITY_WH * 100.0, 2),
            "circuits":         circuits,
            # Loads / lights state echoed so the GUI can sync its toggle
            # buttons on connect or reconnect. Beyond the MQTT-analogue
            # contract -- documented in pysim/README.md.
            "loads":            dict(self.loads_on),
            "lights":           dict(self.lights_on),
        }

    # ------------------------------------------------------------------
    # Internals
    # ------------------------------------------------------------------
    def _compute_demand(self) -> dict[str, float]:
        """Raw per-circuit power demand, before busbar gating."""
        demand: dict[str, float] = {}
        demand["circuit_lights"] = sum(
            LIGHTS_GROUP_W[r] for r, on in self.lights_on.items() if on
        )
        for circuit, load_ids in CIRCUIT_LOADS.items():
            demand[circuit] = sum(
                LOAD_W[lid] for lid in load_ids if self.loads_on.get(lid, False)
            )
        return demand

    def _source_for(self, circuit_id: str) -> str:
        if self.grid_on:
            return "grid"
        if circuit_id in ESSENTIAL_CIRCUITS and self.ups_soc_wh > 0.0:
            return "ups"
        return "off"
