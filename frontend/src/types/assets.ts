/**
 * Asset register schema for the apartment digital twin MVP.
 *
 * This schema is the contract between the BIM model (Bonsai/IFC),
 * the simulation (Simulink), and the frontend viewer. Field names are
 * aligned with IFC property set conventions where practical, so the
 * same schema can be populated from a real IFC file in production.
 *
 * The IFC custom property set name used in Bonsai is:
 *   Pset_BidvestDigitalTwin
 */

export type AssetType =
  | 'space'      // an IfcSpace (room)
  | 'db_board'   // distribution board
  | 'circuit'    // a circuit on a DB
  | 'load'       // an individual load (light, plug, appliance)
  | 'ups'        // uninterruptible power supply
  | 'meter';     // a measurement point (real or virtual)

export type Criticality = 'critical' | 'important' | 'standard';

export type LoadType =
  | 'lighting'
  | 'small_power'       // general plug points
  | 'hvac'
  | 'it_equipment'
  | 'kitchen_appliance'
  | 'water_heating'
  | 'other';

interface AssetCommon {
  /** Unique identifier within this project. */
  id: string;
  /** IFC GlobalId for assets sourced from an IFC file. */
  ifcGlobalId?: string;
  type: AssetType;
  /** Human-readable name (e.g. "DB-1", "Kitchen Light Circuit"). */
  name: string;
  /** Reference to the space (room) containing this asset, if any. */
  spaceId?: string;
  notes?: string;
}

export interface Space extends AssetCommon {
  type: 'space';
  area_m2?: number;
}

export interface DbBoard extends AssetCommon {
  type: 'db_board';
  voltage_v: number;        // nominal voltage (e.g. 230 single-phase, 400 three-phase)
  phases: 1 | 3;
  rated_current_a: number;  // main breaker rating
}

export interface Circuit extends AssetCommon {
  type: 'circuit';
  parentBoardId: string;    // the DB board this circuit lives on
  breaker_rating_a: number;
  /** UPS asset id if this circuit is on UPS-backed supply. */
  upsBackedBy?: string;
  /** Loads connected to this circuit. */
  loadIds: string[];
}

export interface Load extends AssetCommon {
  type: 'load';
  loadType: LoadType;
  parentCircuitId: string;
  rated_power_w: number;
  criticality: Criticality;
}

export interface Ups extends AssetCommon {
  type: 'ups';
  rated_power_va: number;
  battery_capacity_wh: number;
  /** Circuits whose supply this UPS protects. */
  protectedCircuitIds: string[];
}

export interface Meter extends AssetCommon {
  type: 'meter';
  /** What this meter measures, in plain text (e.g. "DB-1 main incomer"). */
  measurementPoint: string;
  /** Time-series channel id this meter publishes to. */
  channelId: string;
}

export type Asset = Space | DbBoard | Circuit | Load | Ups | Meter;

export interface AssetRegister {
  projectId: string;
  projectName: string;
  /** Source IFC file the register was derived from, if applicable. */
  ifcSourceFile?: string;
  /** Schema version for forward compatibility. */
  schemaVersion: '0.1.0';
  assets: Asset[];
}
