import { describe, expect, it } from 'vitest';
import {
  createTrackModel,
  OTHER_FOOTPRINT,
  SELECTED_FOOTPRINT,
  syncTrackedSatellites,
  updateTrackedSatellites,
  type TrackUpdateInput,
} from '../../components/ground-track/track-model';
import { parseTlePair } from '../../core/orbit/tle-parser';
import { DEFAULT_OBSERVER } from '../../stores/observer-store';
import type { SatelliteRecord } from '../../types/satellite';

const ISS = parseTlePair(
  'ISS (ZARYA)',
  '1 25544U 98067A   19156.50900463  .00003075  00000-0  59442-4 0  9992',
  '2 25544  51.6433  59.2583 0008217  16.4489 347.6017 15.51174618173442',
);
const T0 = Date.UTC(2019, 5, 5, 12, 0, 0);

const records = (n: number, from = 0): SatelliteRecord[] =>
  Array.from({ length: n }, (_, i) => ({ noradId: 1000 + from + i, name: `OBJ ${from + i}`, category: 'iss', groups: [], tle: ISS, tleSourceGroup: null }));

const input = (over: Partial<TrackUpdateInput> = {}): TrackUpdateInput => ({
  nowMs: T0,
  rate: 1,
  observer: DEFAULT_OBSERVER,
  minElevationDeg: 10,
  aheadRevs: 1,
  selectedId: null,
  ...over,
});

describe('ground-track model', () => {
  it('serves the selected object fully on the first frame and budgets the others', () => {
    const model = createTrackModel();
    syncTrackedSatellites(model, records(20));
    updateTrackedSatellites(model, input({ selectedId: 1010 }));

    expect(model.selected?.record.noradId).toBe(1010);
    expect(model.selected?.footprint?.boundary).toHaveLength(SELECTED_FOOTPRINT.points);
    expect(model.selected?.track?.points.length).toBeGreaterThan(100);
    // Every object is propagated every frame.
    expect(model.satellites.every((s) => s.state)).toBe(true);
    const others = model.satellites.filter((s) => s !== model.selected);
    const footprints = others.filter((s) => s.footprint).length;
    const tracks = others.filter((s) => s.track).length;
    expect(footprints).toBeGreaterThan(0);
    expect(footprints).toBeLessThan(others.length);
    expect(tracks).toBeGreaterThan(0);
    expect(tracks).toBeLessThan(footprints);
    for (const s of others) if (s.footprint) expect(s.footprint.boundary).toHaveLength(OTHER_FOOTPRINT.points);
  });

  it('gets every object its footprint and track within a few frames', () => {
    const model = createTrackModel();
    syncTrackedSatellites(model, records(20));
    for (let f = 0; f < 10; f++) updateTrackedSatellites(model, input({ nowMs: T0 + f * 16 }));
    expect(model.selected).toBeNull();
    expect(model.satellites.every((s) => s.footprint && s.track)).toBe(true);
  });

  it('keeps work already done when the list changes', () => {
    const recs = records(3);
    const model = createTrackModel();
    syncTrackedSatellites(model, recs);
    updateTrackedSatellites(model, input({ selectedId: 1000 }));
    const kept = model.satellites[0]!;
    syncTrackedSatellites(model, [recs[0]!, ...records(2, 3)]);
    expect(model.satellites[0]).toBe(kept);
    expect(kept.track).not.toBeNull();
    expect(model.satellites.slice(1).every((s) => s.track === null)).toBe(true);
  });
});
