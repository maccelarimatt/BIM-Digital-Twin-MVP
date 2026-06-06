% init_parameters.m
% Defines all tunable control parameters for the apartment model.
% Run this before starting the simulation.

% Grid control (active-low: 0 = grid on, 1 = grid off / loadshedding)
cmd_grid = 0;

% Load controls (active-high: 1 = on, 0 = off)
cmd_geyser = 0;
cmd_oven = 0;
cmd_washing_machine = 0;
cmd_fridge = 1;            % fridge on by default

cmd_plug_1 = 0;
cmd_plug_2 = 0;
cmd_plug_3 = 0;
cmd_plug_4 = 0;

cmd_lights_main = 0;
cmd_lights_bedroom = 0;
cmd_lights_bathroom = 0;