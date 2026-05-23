# Apartment Electrical Model — Component Reference

Reference specifications and expected behaviour for each modelled
component in the apartment digital twin MVP. Values listed are the
design intent for the Simulink model; small deviations of a few
percent in scoped power readings are expected and acceptable.

Voltage assumed: 230 V RMS, 50 Hz, single-phase, line-to-neutral.
Peak voltage: 230 × √2 = 325.27 V.

================================================================
ARCHITECTURE OVERVIEW
================================================================

The apartment has two busbars, separated to reflect typical South
African residential battery-backup convention:

GRID BUSBAR — fed by grid only, drops during loadshedding
    Geyser_Circuit
    Kitchen_Circuit
    Washing_Machine_Circuit

ESSENTIAL BUSBAR — fed by grid OR UPS, remains live during loadshedding
    Lights_Circuit
    Plugs_Circuit
    Fridge_Circuit (Essential_Circuit)

Note: this differs from commercial UPS architecture, where typically
only a small "essential" circuit subset (server racks, emergency
lighting) is protected. SA residential battery systems are larger and
back up most loads except high-draw resistive heating elements.

================================================================
GRID SOURCE
================================================================

AC Voltage Source
    Type:           Sinusoidal
    RMS voltage:    230 V
    Peak amplitude: 230*sqrt(2) ≈ 325.27 V
    Frequency:      50 Hz (configured as 2*pi*50 rad/s in Simulink)
    Phase:          0
    Reference:      Tied to Electrical Reference (ground)

================================================================
UPS / BATTERY BACKUP SYSTEM
================================================================

Battery (Simscape Electrical → Sources → Battery)
    Nominal voltage:       24 V
    Cell capacity:         37.5 A·hr
    Internal resistance:   2 Ω (note: high for new SLA; representative
                           of an aged pack)
    V1 (charge curve):     23 V
    AH1 (charge curve):    25 A·hr
    Initial charge:        37.5 A·hr (100%, ticked, High priority)
    Energy capacity:       900 Wh (24 V × 37.5 A·hr)

UPS Inverter (Controlled Voltage Source)
    Reference signal:      Sine wave, amplitude 230*sqrt(2),
                           frequency 2*pi*50 rad/s
    Output:                Idealised 230 V RMS, 50 Hz
    Note:                  This is an idealised model. A real UPS
                           inverter would have switching transients,
                           output filtering, and a small transfer
                           delay (5-10 ms). These are not modelled.

Transfer logic
    Grid Breaker:          Closed when vT = 1 (grid up)
    UPS Breaker:           Closed when NOT(vT) = 1 (grid down)
    Result:                Only one source feeds the Essential Busbar
                           at any time.

================================================================
MAIN DISTRIBUTION BOARD
================================================================

Main feeder
    Nominal voltage:       230 V single-phase
    Rated current:         60 A (main breaker, not currently modelled
                           as a trip-on-overcurrent element)

================================================================
CIRCUIT: LIGHTS  (Essential Busbar — UPS-backed)
================================================================

Breaker rating:        10 A
Internal switch:       SPST per light, control threshold 0.5 V
Internal breaker:      Always closed (Constant 1 V control)

Loads — 12 LED lights, identical:

    Asset ID                  Location   Power   Resistance
    -----------------------   --------   -----   ----------
    load_light_bedroom_1      Bedroom     9 W    5878 Ω
    load_light_bedroom_2      Bedroom     9 W    5878 Ω
    load_light_bedroom_3      Bedroom     9 W    5878 Ω
    load_light_bathroom_1     Bathroom    9 W    5878 Ω
    load_light_bathroom_2     Bathroom    9 W    5878 Ω
    load_light_bathroom_3     Bathroom    9 W    5878 Ω
    load_light_main_1         Main Room   9 W    5878 Ω
    load_light_main_2         Main Room   9 W    5878 Ω
    load_light_main_3         Main Room   9 W    5878 Ω
    load_light_main_4         Main Room   9 W    5878 Ω
    load_light_main_5         Main Room   9 W    5878 Ω
    load_light_main_6         Main Room   9 W    5878 Ω

Parallel equivalent (all 12 on): 5878 / 12 = 490 Ω
Total power (all 12 on):         12 × 9 = 108 W
RMS current (all 12 on):         108 / 230 = 0.47 A
Peak instantaneous power:        216 W
Expected scope mean:             ~102 W (5-6% loss expected)

Loadshedding response: stays alive (UPS-backed).

================================================================
CIRCUIT: KITCHEN POWER  (Grid Busbar — not UPS-backed)
================================================================

Breaker rating:        20 A
Internal switch:       SPST, control threshold 0.5 V
Internal breaker:      Always closed (Constant 1 V control)

Loads — single oven/convection stove:

    Asset ID    Location    Power    Resistance
    ---------   ---------   ------   ----------
    load_oven   Main Room   3000 W   17.63 Ω

RMS current:                  3000 / 230 = 13.0 A
Peak instantaneous power:     6000 W
Expected scope mean:          ~2900 W (within tolerance)

Loadshedding response: drops to zero (grid only).

================================================================
CIRCUIT: WASHING MACHINE  (Grid Busbar — not UPS-backed)
================================================================

Breaker rating:        20 A
Internal switch:       SPST, control threshold 0.5 V
Internal breaker:      Always closed (Constant 1 V control)

Loads — single washing machine:

    Asset ID               Location    Power    Resistance
    --------------------   ---------   ------   ----------
    load_washing_machine   Bathroom    2200 W   24.05 Ω

RMS current:                  2200 / 230 = 9.6 A
Peak instantaneous power:     4400 W
Expected scope mean:          ~2100 W (within tolerance)

Loadshedding response: drops to zero (grid only).

Modelling simplification: the washing machine is modelled as a pure
resistor. A real washing machine has:
  - Motor inrush current ~3-5x rated for ~200 ms during start
  - Heating element on/off based on wash phase (~2000 W)
  - Spin cycle on motor only (~500 W)
  - Idle/pause periods (~10 W)
These dynamic phases are not modelled in the MVP.

================================================================
CIRCUIT: GEYSER  (Grid Busbar — not UPS-backed)
================================================================

Breaker rating:        20 A
Internal switch:       SPST, control threshold 0.5 V
Internal breaker:      Always closed (Constant 1 V control)

Loads — single resistive heating element:

    Asset ID      Location   Power    Resistance
    -----------   --------   ------   ----------
    load_geyser   Bathroom   3000 W   17.63 Ω

RMS current:                  3000 / 230 = 13.0 A
Peak instantaneous power:     6000 W
Expected scope mean:          ~2900 W (within tolerance)

Loadshedding response: drops to zero (grid only).

Modelling note: a real geyser is thermostat-controlled and cycles
on/off with a duty cycle of approximately 20-30% averaged over 24h.
The MVP models the heating element only — the thermostat behaviour
will be added later via the scenario driver toggling load_geyser
on/off according to a realistic schedule.

================================================================
CIRCUIT: GENERAL PLUGS  (Essential Busbar — UPS-backed)
================================================================

Breaker rating:        20 A
Internal switch:       SPST per outlet, control threshold 0.5 V
Internal breaker:      Always closed (Constant 1 V control)

Loads — 4 plug outlets:

    Asset ID       Location    Description       Power    Resistance
    ------------   ---------   ---------------   ------   ----------
    load_plug_1    Main Room   TV / Media        150 W    352.7 Ω
    load_plug_2    Main Room   Workspace         200 W    264.5 Ω
    load_plug_3    Bedroom     Bedroom outlet    100 W    529.0 Ω
    load_plug_4    Main Room   General outlet     80 W    661.3 Ω

Combined power (all on):      530 W
Combined RMS current:         530 / 230 = 2.30 A
Peak instantaneous power:     1060 W
Expected scope mean:          ~505 W (within tolerance)

Loadshedding response: stays alive (UPS-backed).

================================================================
CIRCUIT: ESSENTIAL (FRIDGE)  (Essential Busbar — UPS-backed)
================================================================

Breaker rating:        10 A
Internal switch:       SPST, control threshold 0.5 V
Internal breaker:      Always closed (Constant 1 V control)

Loads — single fridge compressor:

    Asset ID      Location   Power    Resistance
    -----------   --------   ------   ----------
    load_fridge   Main Room   150 W    352.7 Ω

RMS current:                  150 / 230 = 0.65 A
Peak instantaneous power:     300 W
Expected scope mean:          ~143 W (within tolerance)

Loadshedding response: stays alive (UPS-backed). This is the
canonical demonstration of the UPS transfer working.

Modelling simplification: the fridge is modelled as a pure resistor
at full power (compressor always running). A real fridge:
  - Has a compressor that cycles roughly 30% duty over time
  - Has motor inrush at compressor start (~3x rated for ~200 ms)
  - Has a small idle / electronics load when compressor is off (~5 W)
These dynamic phases will be added in the scenario driver and/or
through an RL branch upgrade in a later refinement.

================================================================
EXPECTED TOTAL APARTMENT LOAD
================================================================

All loads on, grid up (t < 5s):

    Circuit               Power       Notes
    -------------------   ---------   ------------------------
    Lights                  108 W     12 LEDs all on
    Kitchen                3000 W     Oven on
    Washing Machine        2200 W     Wash cycle running
    Geyser                 3000 W     Heating element active
    Plugs                   530 W     4 outlets all loaded
    Fridge                  150 W     Compressor running
    -----                  ------
    TOTAL                  8988 W     ≈9 kW (~39 A RMS)

This is the high-water mark for the apartment. Realistic instantaneous
peak in a real home would be similar; not all loads typically run
simultaneously in practice.

All loads on, grid down (t ≥ 5s):

    Circuit               Power       Notes
    -------------------   ---------   ------------------------
    Lights                  108 W     UPS-backed
    Plugs                   530 W     UPS-backed
    Fridge                  150 W     UPS-backed
    Others                    0 W     Grid only — dropped
    -----                  ------
    TOTAL                   788 W     ≈3.4 A RMS

UPS runtime estimate at this load:
    Battery energy:        900 Wh
    Load:                  788 W
    Runtime:               900 / 788 ≈ 1.14 hours (68 minutes)

This is a realistic UPS runtime for an undersized backup. A
proper SA residential battery system (typically 5 kWh+) would last
many hours under the same essential load.

================================================================
SCHEMA AND CONVENTIONS
================================================================

Asset IDs match the entries in:
    frontend/src/data/sample-assets.json

Channel IDs for the time-series export will follow the pattern:
    <circuit_id>_p          for circuit power (W)
    <circuit_id>_state      for circuit source state (grid/ups/off)
    ups_main_soc            for UPS state of charge (%)

These match the schema in:
    frontend/src/types/timeseries.ts

================================================================
HONEST SCOPE LIMITATIONS
================================================================

1. All loads are modelled as pure resistors. Real loads include
   inductive (motors), capacitive (electronics), and non-linear
   (LED drivers, switch-mode supplies) characteristics not captured.

2. The UPS transfer is idealised — no transfer delay, no glitch.
   Real UPS would show 5-10 ms transfer.

3. No protection coordination between main breaker, circuit breakers,
   and downstream protection. Real systems have selective tripping
   not modelled here.

4. No harmonic content. Linear-resistive loads produce only
   fundamental 50 Hz. Real homes have significant harmonics.

5. No temperature effects on battery capacity, motor efficiency,
   or heating element resistance.

6. Geyser modelled as always-on rather than thermostat-cycling.
   To be addressed by the scenario driver in Stage 4.

These simplifications are appropriate for the MVP scope (apartment-
scale, building operations focus, not power electronics engineering).
