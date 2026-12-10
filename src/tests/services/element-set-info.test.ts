import { describe, expect, it } from 'vitest';
import { parseTlePair } from '../../core/orbit/tle-parser';
import { catalogNumberUrl, groupUrl } from '../../services/celestrak';
import { describeElementSet } from '../../services/element-set-info';
import type { CatalogGroupStatus, SatelliteRecord } from '../../types/satellite';

const L1 = '1 25544U 98067A   19156.50900463  .00003075  00000-0  59442-4 0  9992';
const L2 = '2 25544  51.6433  59.2583 0008217  16.4489 347.6017 15.51174618173442';
const TLE = parseTlePair('ISS (ZARYA)', L1, L2);
const FETCHED = 1_800_000_000_000;

const record = (over: Partial<SatelliteRecord> = {}): SatelliteRecord => ({
  noradId: 25544,
  name: 'ISS (ZARYA)',
  category: 'iss',
  groups: ['stations'],
  primaryGroup: 'stations',
  filterLeaves: ['stations'],
  tle: TLE,
  tleSourceGroup: 'stations',
  ...over,
});

const group = (over: Partial<CatalogGroupStatus> = {}): CatalogGroupStatus => ({
  groupId: 'stations',
  role: 'membership',
  source: 'cache',
  fetchedAtMs: FETCHED,
  recordCount: 1,
  rejectedCount: 0,
  error: null,
  ...over,
});

describe('describeElementSet', () => {
  it('returns the raw three-line set with its group download details', () => {
    const info = describeElementSet(record(), [group({ groupId: 'weather', fetchedAtMs: 1 }), group()], []);
    expect(info).toEqual({
      text: `ISS (ZARYA)\n${L1}\n${L2}`,
      epochMs: TLE.epochMs,
      sourceLabel: 'CelesTrak GP, group "Space Stations" (OMM CSV)',
      url: groupUrl('stations'),
      fetchedAtMs: FETCHED,
      servedFrom: 'cache',
      refreshError: null,
    });
  });

  it('uses the per-object status for objects added by NORAD id', () => {
    const info = describeElementSet(
      record({ groups: [], tleSourceGroup: null }),
      [group()],
      [{ noradId: 25544, source: 'cache', fetchedAtMs: FETCHED - 5, error: 'CelesTrak unreachable' }],
    );
    expect(info).toMatchObject({
      sourceLabel: 'CelesTrak GP, NORAD 25544 (OMM CSV)',
      url: catalogNumberUrl(25544),
      fetchedAtMs: FETCHED - 5,
      refreshError: 'CelesTrak unreachable',
    });
  });

  it('reports an unknown download when no status matches', () => {
    expect(describeElementSet(record(), [], [])).toMatchObject({ fetchedAtMs: null, servedFrom: 'none' });
  });

  it('returns null when the record carries no element lines', () => {
    expect(describeElementSet(record({ tle: { ...TLE, line1: '', line2: '' } }), [group()], [])).toBeNull();
  });
});
