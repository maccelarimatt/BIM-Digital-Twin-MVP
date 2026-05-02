/**
 * Time-series schema for the apartment digital twin MVP.
 *
 * A time-series dataset is the output of a single Simulink simulation run,
 * exported as JSON for offline playback in the frontend. The same schema
 * is intended to be the structural template for live MQTT topic payloads
 * in the production architecture, so the frontend playback engine and the
 * eventual MQTT subscriber can share most of their parsing code.
 */

export type ChannelType =
  | 'power_w'         // instantaneous active power, watts
  | 'voltage_v'       // line voltage
  | 'current_a'       // line current
  | 'soc_percent'     // state of charge, 0–100
  | 'state'           // discrete state, see StateValue below
  | 'energy_wh';      // accumulated energy

/**
 * Permitted values for channels of type 'state'. Kept as a union to
 * make state transitions easy to reason about in the playback engine.
 */
export type StateValue =
  | 'on'
  | 'off'
  | 'grid'            // running on grid supply
  | 'ups'             // running on UPS supply
  | 'loadshed'        // grid down, no UPS protection
  | 'fault';

export interface Channel {
  id: string;
  /** Asset this channel relates to (must match an id in the AssetRegister). */
  assetId: string;
  type: ChannelType;
  /** Display unit (e.g. "W", "V", "%"). */
  unit: string;
  description?: string;
}

export interface TimeSeriesMetadata {
  name: string;
  description?: string;
  /** ISO 8601 timestamp of the simulation start. */
  startTime: string;
  sampleRateHz: number;
  durationSeconds: number;
  /** Free-text scenario tag (e.g. "stage4_loadshedding"). */
  scenario?: string;
}

export interface Sample {
  /** Seconds since metadata.startTime. */
  t: number;
  /** Values aligned positionally with the channels array. */
  v: (number | StateValue)[];
}

export interface TimeSeriesDataset {
  schemaVersion: '0.1.0';
  metadata: TimeSeriesMetadata;
  channels: Channel[];
  samples: Sample[];
}
