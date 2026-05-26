% run_simulation.m
%
% Runs the apartment electrical simulation for a given scenario and
% exports results as a JSON file matching the time-series schema in
% frontend/src/types/timeseries.ts.
%
% Usage:
%   run_simulation('loadshedding_stage4')
%   run_simulation('normal_day')
%   run_simulation('geyser_cycle')

function run_simulation(scenario_name)

    if nargin < 1
        scenario_name = 'loadshedding_stage4';
    end

    fprintf('Running scenario: %s\n', scenario_name);

    % --- Load scenario definition ---
    scenario_file = fullfile('scenarios', [scenario_name '.mat']);
    if ~isfile(scenario_file)
        error('Scenario file not found: %s', scenario_file);
    end
    load(scenario_file, 'scenario');

    % --- Configure model from scenario ---
    model = 'apartment_electrical';
    load_system(model);
    set_param(model, 'StopTime', num2str(scenario.duration_s));

    % Push the events table into the base workspace where the Stateflow
    % chart reads it on initialisation.
    assignin('base', 'scenario_events', scenario.events);
    assignin('base', 'scenario_duration', scenario.duration_s);
    assignin('base', 'scenario_sample_rate', scenario.sample_rate_hz);

    % --- Run simulation ---
    fprintf('Simulating %d seconds...\n', scenario.duration_s);
    tic;
    sim_out = sim(model);
    elapsed = toc;
    fprintf('Simulation complete in %.1f wall-clock seconds.\n', elapsed);

    % --- Export to JSON ---
    output_dir = 'output';
    if ~isfolder(output_dir)
        mkdir(output_dir);
    end
    json_path = fullfile(output_dir, [scenario_name '.json']);
    export_to_json(sim_out, scenario, scenario_name, json_path);

    fprintf('Exported time-series to %s\n', json_path);

end


function export_to_json(sim_out, scenario, scenario_name, json_path)
% Converts the Simulink output structure into the time-series schema
% defined in frontend/src/types/timeseries.ts and writes it as JSON.

    % --- Channel definitions (must match assetId in sample-assets.json) ---
    channels = struct( ...
        'id',          {}, ...
        'assetId',     {}, ...
        'type',        {}, ...
        'unit',        {}, ...
        'description', {});

    channels(end+1) = struct('id','ch_lights_p',         'assetId','circuit_lights',         'type','power_w',     'unit','W', 'description','Lights circuit power');
    channels(end+1) = struct('id','ch_kitchen_p',        'assetId','circuit_kitchen_power',  'type','power_w',     'unit','W', 'description','Kitchen power circuit');
    channels(end+1) = struct('id','ch_general_plugs_p',  'assetId','circuit_general_plugs',  'type','power_w',     'unit','W', 'description','General plugs circuit');
    channels(end+1) = struct('id','ch_geyser_p',         'assetId','circuit_geyser',         'type','power_w',     'unit','W', 'description','Geyser circuit');
    channels(end+1) = struct('id','ch_essential_p',      'assetId','circuit_essential',      'type','power_w',     'unit','W', 'description','Essential (UPS-backed) circuit');
    channels(end+1) = struct('id','ch_essential_state',  'assetId','circuit_essential',      'type','state',       'unit','',  'description','Source feeding essential circuit');
    channels(end+1) = struct('id','ch_db_state',         'assetId','db_main',                'type','state',       'unit','',  'description','DB main incomer state');
    channels(end+1) = struct('id','ch_ups_soc',          'assetId','ups_main',               'type','soc_percent', 'unit','%', 'description','UPS battery SOC');

    % --- Resample to uniform sample rate for clean JSON ---
    sample_rate = scenario.sample_rate_hz;
    t_uniform = (0:1/sample_rate:scenario.duration_s)';

    % Extract each signal from the simulation output and resample.
    % The names below must match the To Workspace variable names in the model.
    signal_vars = {'out_lights_p', 'out_kitchen_p', 'out_general_plugs_p', ...
                   'out_geyser_p', 'out_essential_p', 'out_essential_state', ...
                   'out_db_state', 'out_ups_soc'};

    n_samples = numel(t_uniform);
    n_channels = numel(channels);
    values = cell(n_samples, n_channels);

    for ch_idx = 1:n_channels
        ts = sim_out.(signal_vars{ch_idx});
        if isa(ts, 'timeseries')
            resampled = resample(ts, t_uniform);
            data = resampled.Data;
        else
            % Handle Simulink.SimulationData.Dataset or struct outputs
            data = ts.Values.Data;
        end

        is_state_channel = strcmp(channels(ch_idx).type, 'state');
        for s_idx = 1:n_samples
            if is_state_channel
                values{s_idx, ch_idx} = state_code_to_string(data(s_idx));
            else
                values{s_idx, ch_idx} = round(data(s_idx), 2);
            end
        end
    end

    % --- Build samples array ---
    samples = cell(n_samples, 1);
    for s_idx = 1:n_samples
        samples{s_idx} = struct( ...
            't', t_uniform(s_idx), ...
            'v', {values(s_idx, :)});
    end

    % --- Build the dataset structure ---
    dataset = struct( ...
        'schemaVersion', '0.1.0', ...
        'metadata', struct( ...
            'name',            scenario_name, ...
            'description',     scenario.description, ...
            'startTime',       datestr(now, 'yyyy-mm-ddTHH:MM:SSZ'), ...
            'sampleRateHz',    sample_rate, ...
            'durationSeconds', scenario.duration_s, ...
            'scenario',        scenario_name), ...
        'channels', channels, ...
        'samples',  {samples});

    % --- Write JSON ---
    json_str = jsonencode(dataset, 'PrettyPrint', true);
    fid = fopen(json_path, 'w');
    fprintf(fid, '%s', json_str);
    fclose(fid);

end


function s = state_code_to_string(code)
% Maps numeric state codes from Simulink to string values matching
% StateValue in the time-series schema.
    switch code
        case 0, s = 'off';
        case 1, s = 'on';
        case 2, s = 'grid';
        case 3, s = 'ups';
        case 4, s = 'loadshed';
        case 5, s = 'fault';
        otherwise, s = 'off';
    end
end
