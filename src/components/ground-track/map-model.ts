/**
 * Per-frame state of every satellite drawn on the ground-track map, kept
 * outside React (no re-render per frame). The map's frame loop calls
 * `updateMapSatellites` once per animation frame and then draws from it.
 *
 * Normally only the selected satellite is shown. With the "Tracked only"
 * filter on, every visible Tracked-list object is shown too; the selected one
 * always gets its work done first, and the others share a per-frame budget so
 * a long Tracked list or fast playback cannot stall a frame.
 */
import { computeFootprint, observerFootprintVisibility, type Footprint } from '../../core/orbit/footprint';
import { computeGroundTrack, groundTrackWindow, type GroundTrackPoint } from '../../core/orbit/ground-track';
import { computeSatelliteState } from '../../core/orbit/satellite-propagator';
import { satrecFor, type SatRec } from '../../core/orbit/sgp4';
import type { SatelliteState } from '../../types/orbital';
import type { ObserverLocation } from '../../types/observer';
import type { SatelliteRecord } from '../../types/satellite';
import { footprintRing, type FootprintRing } from './mercator';

/** Historical track length, orbital periods. */
export const PAST_REVS = 0.5;
/** Longest interval between track regenerations, ms. */
const MAX_REGEN_MS = 2 * 3_600_000;

/** Footprint detail and refresh distance: full for the selected object, lighter for the rest. */
const SELECTED_FOOTPRINT = { points: 128, moveKm: 5 } as const;
const OTHER_FOOTPRINT = { points: 64, moveKm: 25 } as const;
/** Work allowed per frame for non-selected objects. */
const OTHER_FOOTPRINTS_PER_FRAME = 6;
const OTHER_TRACKS_PER_FRAME = 3;

export interface MapTrack {
  points: GroundTrackPoint[];
  pastMs: number;
  futureMs: number;
  /** Inputs the samples were generated for. */
  anchorMs: number;
  bucketMs: number;
  aheadRevs: number;
}

export interface MapSatellite {
  record: SatelliteRecord;
  satrec: SatRec | null;
  /** Propagated state at the last frame's simulation time, or null (SGP4 failed). */
  state: SatelliteState | null;
  footprint: Footprint | null;
  ring: FootprintRing | null;
  /** Where the satellite was, and the mask, when `footprint` was computed. */
  footprintBasis: { x: number; y: number; z: number; minElevationDeg: number; points: number } | null;
  /** The observer sees the object at or above the footprint mask. */
  observerInside: boolean;
  track: MapTrack | null;
}

export interface MapModel {
  satellites: MapSatellite[];
  /** Records the list was built from (reference), to detect changes cheaply. */
  source: readonly SatelliteRecord[] | null;
  /** Round-robin cursor for the shared budget. */
  cursor: number;
}

export function createMapModel(): MapModel {
  return { satellites: [], source: null, cursor: 0 };
}

/** Rebuilds the satellite list when the records change, keeping work already done for unchanged ones. */
export function syncMapSatellites(model: MapModel, records: readonly SatelliteRecord[]): void {
  if (model.source === records) return;
  const previous = new Map(model.satellites.map((s) => [s.record.noradId, s]));
  model.satellites = records.map((record) => {
    const old = previous.get(record.noradId);
    if (old && old.record === record) return old;
    let satrec: SatRec | null = null;
    try {
      satrec = satrecFor(record.tle);
    } catch {
      // Shown as an error by the readout when selected; otherwise just not drawn.
    }
    return { record, satrec, state: null, footprint: null, ring: null, footprintBasis: null, observerInside: false, track: null };
  });
  model.source = records;
  model.cursor = 0;
}

export interface MapUpdateInput {
  nowMs: number;
  /** Signed playback rate, 0 when paused. */
  rate: number;
  observer: ObserverLocation;
  minElevationDeg: number;
  aheadRevs: number;
  selectedId: number | null;
}

/** Propagates every satellite to `nowMs` and refreshes footprints and tracks within budget. */
export function updateMapSatellites(model: MapModel, input: MapUpdateInput): void {
  const { nowMs, observer, minElevationDeg, selectedId } = input;
  let footprintBudget = OTHER_FOOTPRINTS_PER_FRAME;
  let trackBudget = OTHER_TRACKS_PER_FRAME;
  const sats = model.satellites;
  const n = sats.length;
  // Start the shared budget where the last frame left off, so every object gets its turn.
  const start = n > 0 ? model.cursor % n : 0;
  let lastServed = -1;
  for (let j = 0; j < n; j++) {
    const idx = (start + j) % n;
    const sat = sats[idx]!;
    const selected = sat.record.noradId === selectedId;
    if (!sat.satrec) continue;
    const state = computeSatelliteState(sat.satrec, nowMs);
    sat.state = state;
    if (!state) {
      sat.footprint = null;
      sat.ring = null;
      sat.footprintBasis = null;
      sat.observerInside = false;
      continue;
    }

    const p = state.ecef.positionKm;
    const fpCfg = selected ? SELECTED_FOOTPRINT : OTHER_FOOTPRINT;
    const b = sat.footprintBasis;
    const stale =
      !b ||
      b.minElevationDeg !== minElevationDeg ||
      b.points !== fpCfg.points ||
      Math.hypot(p.x - b.x, p.y - b.y, p.z - b.z) > fpCfg.moveKm;
    if (stale && (selected || footprintBudget > 0)) {
      if (!selected) {
        footprintBudget--;
        lastServed = idx;
      }
      const fp = computeFootprint(p, minElevationDeg, fpCfg.points);
      sat.footprint = fp;
      sat.ring = fp ? footprintRing(fp.boundary, fp.subSatellite.latitudeDeg, fp.subSatellite.longitudeDeg) : null;
      sat.footprintBasis = { x: p.x, y: p.y, z: p.z, minElevationDeg, points: fpCfg.points };
    }
    // One look-angle evaluation, so it is exact every frame.
    sat.observerInside = observerFootprintVisibility(p, observer, minElevationDeg).inside;

    if (trackStale(sat, input) && (selected || trackBudget > 0)) {
      if (!selected) {
        trackBudget--;
        lastServed = idx;
      }
      sat.track = buildTrack(sat.satrec, sat.record.tle.periodMin, input);
    }
  }
  if (lastServed >= 0) model.cursor = lastServed + 1;
}

function trackParams(periodMin: number, input: MapUpdateInput) {
  const win = groundTrackWindow(periodMin, PAST_REVS, input.aheadRevs);
  // The bucket widens with the playback rate so fast playback does not outrun it.
  const bucketMs = Math.min(MAX_REGEN_MS, Math.max(win.stepMs * 8, Math.abs(input.rate) * 1000));
  const anchorMs = Math.floor(input.nowMs / bucketMs) * bucketMs;
  return { win, bucketMs, anchorMs };
}

function trackStale(sat: MapSatellite, input: MapUpdateInput): boolean {
  const t = sat.track;
  if (!t) return true;
  const { bucketMs, anchorMs } = trackParams(sat.record.tle.periodMin, input);
  return t.anchorMs !== anchorMs || t.bucketMs !== bucketMs || t.aheadRevs !== input.aheadRevs;
}

/**
 * Samples the ground track for a window around simulation time. Samples are
 * regenerated only when time leaves the current bucket, not per frame; the
 * extra bucket on each side keeps a not-yet-regenerated track covering the
 * window. The exact past/future split is drawn per frame.
 */
function buildTrack(satrec: SatRec, periodMin: number, input: MapUpdateInput): MapTrack {
  const { win, bucketMs, anchorMs } = trackParams(periodMin, input);
  const points = computeGroundTrack(satrec, anchorMs - win.pastMs - bucketMs, anchorMs + win.futureMs + 2 * bucketMs, win.stepMs);
  return { points, pastMs: win.pastMs, futureMs: win.futureMs, anchorMs, bucketMs, aheadRevs: input.aheadRevs };
}
