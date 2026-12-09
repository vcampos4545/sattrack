/**
 * Per-frame state of the satellite drawn on the ground-track globe (the
 * selected object), kept outside React (no re-render per frame). The globe's
 * scene calls `updateTrackModel` once per animation frame, before anything
 * draws from it.
 */
import { computeFootprint, observerFootprintVisibility, type Footprint } from '../../core/orbit/footprint';
import { computeGroundTrack, groundTrackWindow, type GroundTrackPoint } from '../../core/orbit/ground-track';
import { computeSatelliteState } from '../../core/orbit/satellite-propagator';
import { satrecFor, type SatRec } from '../../core/orbit/sgp4';
import type { SatelliteState } from '../../types/orbital';
import type { ObserverLocation } from '../../types/observer';
import type { SatelliteRecord } from '../../types/satellite';

/** Historical track length, orbital periods. */
export const PAST_REVS = 0.5;
/** Longest interval between track regenerations, ms. */
const MAX_REGEN_MS = 2 * 3_600_000;

/** Footprint detail and the distance the satellite moves before it is recomputed. */
export const FOOTPRINT = { points: 128, moveKm: 5 } as const;

export interface GroundTrackSamples {
  points: GroundTrackPoint[];
  pastMs: number;
  futureMs: number;
  /** Inputs the samples were generated for. */
  anchorMs: number;
  bucketMs: number;
  aheadRevs: number;
}

export interface TrackedSatellite {
  record: SatelliteRecord;
  satrec: SatRec | null;
  /** Propagated state at the last frame's simulation time, or null (SGP4 failed). */
  state: SatelliteState | null;
  footprint: Footprint | null;
  /** Where the satellite was, and the mask, when `footprint` was computed. */
  footprintBasis: { x: number; y: number; z: number; minElevationDeg: number } | null;
  /** The observer sees the object at or above the footprint mask. */
  observerInside: boolean;
  track: GroundTrackSamples | null;
}

export interface TrackModel {
  /** The selected object's entry, or null when nothing is selected. */
  selected: TrackedSatellite | null;
}

export function createTrackModel(): TrackModel {
  return { selected: null };
}

/** Points the model at `record` (the selection), keeping work already done when it has not changed. */
export function syncSelectedSatellite(model: TrackModel, record: SatelliteRecord | null): void {
  if (model.selected?.record === record) return;
  if (!record) {
    model.selected = null;
    return;
  }
  let satrec: SatRec | null = null;
  try {
    satrec = satrecFor(record.tle);
  } catch {
    // The readout shows the propagation error; nothing is drawn.
  }
  model.selected = { record, satrec, state: null, footprint: null, footprintBasis: null, observerInside: false, track: null };
}

export interface TrackUpdateInput {
  nowMs: number;
  /** Signed playback rate, 0 when paused. */
  rate: number;
  observer: ObserverLocation;
  minElevationDeg: number;
  aheadRevs: number;
}

/** Propagates the selected satellite to `nowMs` and refreshes its footprint and track when stale. */
export function updateTrackModel(model: TrackModel, input: TrackUpdateInput): void {
  const sat = model.selected;
  if (!sat?.satrec) return;
  const { nowMs, observer, minElevationDeg } = input;
  const state = computeSatelliteState(sat.satrec, nowMs);
  sat.state = state;
  if (!state) {
    sat.footprint = null;
    sat.footprintBasis = null;
    sat.observerInside = false;
    return;
  }

  const p = state.ecef.positionKm;
  const b = sat.footprintBasis;
  if (!b || b.minElevationDeg !== minElevationDeg || Math.hypot(p.x - b.x, p.y - b.y, p.z - b.z) > FOOTPRINT.moveKm) {
    sat.footprint = computeFootprint(p, minElevationDeg, FOOTPRINT.points);
    sat.footprintBasis = { x: p.x, y: p.y, z: p.z, minElevationDeg };
  }
  // One look-angle evaluation, so it is exact every frame.
  sat.observerInside = observerFootprintVisibility(p, observer, minElevationDeg).inside;

  if (trackStale(sat, input)) sat.track = buildTrack(sat.satrec, sat.record.tle.periodMin, input);
}

function trackParams(periodMin: number, input: TrackUpdateInput) {
  const win = groundTrackWindow(periodMin, PAST_REVS, input.aheadRevs);
  // The bucket widens with the playback rate so fast playback does not outrun it.
  const bucketMs = Math.min(MAX_REGEN_MS, Math.max(win.stepMs * 8, Math.abs(input.rate) * 1000));
  const anchorMs = Math.floor(input.nowMs / bucketMs) * bucketMs;
  return { win, bucketMs, anchorMs };
}

function trackStale(sat: TrackedSatellite, input: TrackUpdateInput): boolean {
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
function buildTrack(satrec: SatRec, periodMin: number, input: TrackUpdateInput): GroundTrackSamples {
  const { win, bucketMs, anchorMs } = trackParams(periodMin, input);
  const points = computeGroundTrack(satrec, anchorMs - win.pastMs - bucketMs, anchorMs + win.futureMs + 2 * bucketMs, win.stepMs);
  return { points, pastMs: win.pastMs, futureMs: win.futureMs, anchorMs, bucketMs, aheadRevs: input.aheadRevs };
}
