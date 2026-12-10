import { describe, expect, it } from 'vitest';
import {
  createTrackModel,
  FOOTPRINT,
  syncSelectedSatellite,
  updateTrackModel,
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

const record = (noradId: number): SatelliteRecord => ({ noradId, name: `OBJ ${noradId}`, category: 'iss', groups: [], primaryGroup: null, filterLeaves: ['other:added'], tle: ISS, tleSourceGroup: null });

const input = (over: Partial<TrackUpdateInput> = {}): TrackUpdateInput => ({
  nowMs: T0,
  rate: 1,
  observer: DEFAULT_OBSERVER,
  minElevationDeg: 10,
  aheadRevs: 1,
  ...over,
});

describe('ground-track model', () => {
  it('draws nothing with no selection', () => {
    const model = createTrackModel();
    syncSelectedSatellite(model, null);
    updateTrackModel(model, input());
    expect(model.selected).toBeNull();
  });

  it('computes the selected object\'s state, footprint and track on the first frame', () => {
    const model = createTrackModel();
    syncSelectedSatellite(model, record(1000));
    updateTrackModel(model, input());
    expect(model.selected?.record.noradId).toBe(1000);
    expect(model.selected?.state).not.toBeNull();
    expect(model.selected?.footprint?.boundary).toHaveLength(FOOTPRINT.points);
    expect(model.selected?.track?.points.length).toBeGreaterThan(100);
  });

  it('keeps the work done while the selection is unchanged, and switches with it', () => {
    const a = record(1000);
    const model = createTrackModel();
    syncSelectedSatellite(model, a);
    updateTrackModel(model, input());
    const kept = model.selected!;
    const track = kept.track;

    syncSelectedSatellite(model, a);
    updateTrackModel(model, input({ nowMs: T0 + 16 }));
    expect(model.selected).toBe(kept);
    expect(kept.track).toBe(track);

    syncSelectedSatellite(model, record(2000));
    expect(model.selected?.record.noradId).toBe(2000);
    expect(model.selected?.track).toBeNull();
    updateTrackModel(model, input({ nowMs: T0 + 32 }));
    expect(model.selected?.track).not.toBeNull();

    syncSelectedSatellite(model, null);
    expect(model.selected).toBeNull();
  });
});
