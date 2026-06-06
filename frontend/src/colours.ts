/**
 * Shared status colours. Used by both the marker overlay
 * (markers.ts) and the IFC mesh highlighter (highlighter.ts) so they
 * agree on what "grid", "ups", and "off" look like.
 */

import * as THREE from "three";
import type { SourceState } from "./websocket";

export const COLOURS: Record<SourceState, number> = {
  grid: 0x2e7d32, // green
  ups:  0xef6c00, // amber
  off:  0x6b6b73, // grey
};

/** Build a fresh THREE.Color for a status. Each call returns a new
 * instance so callers can mutate without aliasing. */
export function colourForSource(source: SourceState): THREE.Color {
  return new THREE.Color(COLOURS[source]);
}
