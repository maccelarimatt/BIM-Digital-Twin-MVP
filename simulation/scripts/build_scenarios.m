% build_scenarios.m
%
% Generates the three scenario .mat files in simulation/scenarios/.
% Run this once before running the simulation for the first time, and
% any time you want to change scenario parameters.

function build_scenarios()

    scenarios_dir = 'scenarios';
    if ~isfolder(scenarios_dir)
        mkdir(scenarios_dir);
    end

    build_loadshedding_scenario(scenarios_dir);
    build_normal_day_scenario(scenarios_dir);
    build_geyser_cycle_scenario(scenarios_dir);

    fprintf('Built 3 scenarios in %s/\n', scenarios_dir);
end


function build_loadshedding_scenario(out_dir)
% Compressed 1-hour scenario showing a Stage 4 loadshedding event.
% Grid up for 30 min (normal evening), grid down for 25 min, then restored.

    scenario.name = 'loadshedding_stage4';
    scenario.description = ['Representative loadshedding event. Grid up for 30 min with ' ...
                            'normal evening load, drops at t=1800s, restored at t=3300s. ' ...
                            'UPS transfers the essential circuit (fridge); all other circuits dark.'];
    scenario.duration_s = 3600;
    scenario.sample_rate_hz = 1;

    % Each row: time_s, target_id, action
    % Actions: "on", "off", "grid_on", "grid_off"
    scenario.events = {
        % Initial state at t=0
        0,    "grid",              "grid_on";
        0,    "load_fridge",       "on";

        % Evening activity ramps up
        100,  "load_light_main_1", "on";
        100,  "load_light_main_2", "on";
        100,  "load_plug_1",       "on";    % TV
        100,  "load_plug_2",       "on";    % workspace
        600,  "load_light_bedroom_1", "on";
        900,  "load_oven",         "on";    % start cooking
        1200, "load_geyser",       "on";    % geyser thermostat triggers
        1500, "load_oven",         "off";
        1600, "load_geyser",       "off";

        % LOADSHEDDING STARTS
        1800, "grid",              "grid_off";

        % During loadshedding, only fridge stays on (UPS-backed)
        % All other loads naturally lose power as the bus goes dark

        % GRID RESTORED
        3300, "grid",              "grid_on";
        3320, "load_light_main_1", "on";   % person turns lights back on
        3320, "load_light_main_2", "on";
        3320, "load_plug_1",       "on";
        3400, "load_geyser",       "on";   % geyser thermostat fires
    };

    out_path = fullfile(out_dir, [scenario.name '.mat']);
    save(out_path, 'scenario');
    fprintf('  - %s\n', scenario.name);
end


function build_normal_day_scenario(out_dir)
% 24-hour scenario with realistic single-occupant usage. Sample rate of 1 Hz
% gives ~86k samples which is manageable JSON (~5-8 MB).

    scenario.name = 'normal_day';
    scenario.description = ['Typical 24-hour single-occupancy profile. No loadshedding. ' ...
                            'Captures dawn/dusk lighting, geyser cycling, occupancy-driven plug loads, ' ...
                            'fridge compressor cycling, one cooking event in the evening, ' ...
                            'and a washing machine cycle mid-morning.'];
    scenario.duration_s = 86400;
    scenario.sample_rate_hz = 1;

    % Build the event list programmatically — too many entries to list literally.
    events = {};
    events(end+1, :) = {0, "grid", "grid_on"};
    events(end+1, :) = {0, "load_fridge", "on"};  % fridge always on (compressor cycling handled in Simulink)

    % Morning routine (06:00–08:00, i.e. 21600–28800 s)
    events(end+1, :) = {21600, "load_light_bathroom_1", "on"};
    events(end+1, :) = {21600, "load_light_bathroom_2", "on"};
    events(end+1, :) = {21600, "load_light_bathroom_3", "on"};
    events(end+1, :) = {21620, "load_geyser",          "on"};   % shower heats geyser
    events(end+1, :) = {22500, "load_light_main_1",    "on"};
    events(end+1, :) = {22500, "load_light_main_2",    "on"};
    events(end+1, :) = {23400, "load_oven",            "on"};   % breakfast
    events(end+1, :) = {24300, "load_oven",            "off"};
    events(end+1, :) = {25200, "load_geyser",          "off"};
    events(end+1, :) = {28800, "load_light_bathroom_1", "off"};
    events(end+1, :) = {28800, "load_light_bathroom_2", "off"};
    events(end+1, :) = {28800, "load_light_bathroom_3", "off"};
    events(end+1, :) = {28800, "load_light_main_1",    "off"};
    events(end+1, :) = {28800, "load_light_main_2",    "off"};

    % Mid-morning washing machine cycle (10:00–11:30)
    events(end+1, :) = {36000, "load_washing_machine", "on"};
    events(end+1, :) = {41400, "load_washing_machine", "off"};

    % Workday — apartment mostly empty, fridge continues
    % Geyser thermostat cycles managed by Simulink internally

    % Evening routine (17:30–22:30, i.e. 63000–81000 s)
    events(end+1, :) = {63000, "load_light_main_1",    "on"};
    events(end+1, :) = {63000, "load_light_main_2",    "on"};
    events(end+1, :) = {63000, "load_light_main_3",    "on"};
    events(end+1, :) = {63000, "load_plug_1",          "on"};   % TV on
    events(end+1, :) = {63000, "load_plug_2",          "on"};   % workspace
    events(end+1, :) = {64800, "load_oven",            "on"};   % dinner cooking
    events(end+1, :) = {66600, "load_oven",            "off"};
    events(end+1, :) = {68400, "load_light_bedroom_1", "on"};
    events(end+1, :) = {75600, "load_geyser",          "on"};   % evening shower
    events(end+1, :) = {77400, "load_geyser",          "off"};
    events(end+1, :) = {81000, "load_light_main_1",    "off"};
    events(end+1, :) = {81000, "load_light_main_2",    "off"};
    events(end+1, :) = {81000, "load_light_main_3",    "off"};
    events(end+1, :) = {81000, "load_plug_1",          "off"};
    events(end+1, :) = {81000, "load_light_bedroom_1", "off"};

    scenario.events = events;

    out_path = fullfile(out_dir, [scenario.name '.mat']);
    save(out_path, 'scenario');
    fprintf('  - %s\n', scenario.name);
end


function build_geyser_cycle_scenario(out_dir)
% 4-hour scenario focused on geyser thermostat behaviour. Geyser is the
% dominant single load in most SA homes, so isolating its behaviour is
% useful for validating the model and for energy analysis demonstrations.

    scenario.name = 'geyser_cycle';
    scenario.description = ['4-hour focused scenario showing thermostat-driven geyser duty cycling. ' ...
                            'Geyser is the only significant load other than the fridge. ' ...
                            'Useful for validating duty-cycle behaviour and demonstrating ' ...
                            'energy consumption patterns of resistive heating loads.'];
    scenario.duration_s = 14400;
    scenario.sample_rate_hz = 1;

    scenario.events = {
        0,    "grid",         "grid_on";
        0,    "load_fridge",  "on";
        0,    "load_geyser",  "on";        % geyser enabled; thermostat cycling happens inside Simulink
    };

    out_path = fullfile(out_dir, [scenario.name '.mat']);
    save(out_path, 'scenario');
    fprintf('  - %s\n', scenario.name);
end
