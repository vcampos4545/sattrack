import { describe, expect, it, vi } from 'vitest';
import { CELESTRAK_MIN_REFETCH_MS, CelestrakError, fetchGpText, groupUrl } from '../../services/celestrak';
import {
  createSatelliteCatalog,
  groupCacheKey,
  legacyGroupCacheKey,
  MEMBERSHIP_MAX_AGE_MS,
  REFUSED_RETRY_MS,
  type CachedGpText,
  type CatalogLoadResult,
} from '../../services/satellite-catalog';
import { createMemoryStore, withMemoryFallback, type KeyValueStore } from '../../services/storage';
import { OMM_CSV_HEADER, tleToCsv } from '../fixtures/omm-csv';

const ISS_TLE = [
  'ISS (ZARYA)',
  '1 25544U 98067A   19156.50900463  .00003075  00000-0  59442-4 0  9992',
  '2 25544  51.6433  59.2583 0008217  16.4489 347.6017 15.51174618173442',
].join('\n');
const VANGUARD_TLE = [
  'VANGUARD 1',
  '1 00005U 58002B   00179.78495062  .00000023  00000-0  28098-4 0  4753',
  '2 00005  34.2682 348.7242 1859667 331.7664  19.3264 10.82419157413667',
].join('\n');
const BROKEN_ROW = 'BROKEN,2020-001A,not-a-date,15,.001,51,0,0,0,0,U,99999,999,1,0,0,0';
const ISS = tleToCsv(ISS_TLE);
const VANGUARD = tleToCsv(VANGUARD_TLE);
const BOTH = tleToCsv(`${ISS_TLE}\n${VANGUARD_TLE}`, BROKEN_ROW);

const HOUR = 3_600_000;
const silent = { info: () => {}, warn: () => {} };

function okResponse(text: string) {
  return new Response(text, { status: 200, headers: { 'content-type': 'text/csv' } });
}

function setup(
  opts: { now?: number; fetchImpl?: typeof fetch; cache?: KeyValueStore; sleep?: (ms: number) => Promise<void>; staggerMs?: number } = {},
) {
  let now = opts.now ?? 1_800_000_000_000;
  const cache = opts.cache ?? createMemoryStore();
  const fetchImpl = vi.fn(opts.fetchImpl ?? (async () => okResponse(BOTH)));
  const catalog = createSatelliteCatalog({
    cache,
    fetchImpl,
    wallClock: () => now,
    logger: silent,
    membershipStaggerMs: opts.staggerMs ?? 0,
    progressIntervalMs: 0,
    sleep: opts.sleep,
  });
  return { catalog, cache, fetchImpl, advance: (ms: number) => (now += ms), now: () => now };
}

describe('satellite catalog service', () => {
  it('downloads, validates, caches and categorizes on first load', async () => {
    const { catalog, cache, fetchImpl, now } = setup();
    const result = await catalog.load({ groups: ['stations'], maxAgeMs: 12 * HOUR });
    expect(fetchImpl).toHaveBeenCalledWith(groupUrl('stations'), expect.anything());
    expect(groupUrl('stations')).toMatch(/GROUP=stations&FORMAT=csv$/);
    expect(result.satellites.map((s) => [s.name, s.category])).toEqual([
      ['ISS (ZARYA)', 'iss'],
      ['VANGUARD 1', 'stations'],
    ]);
    expect(result.groupStatus[0]).toMatchObject({ role: 'membership', source: 'network', recordCount: 2, rejectedCount: 1, error: null });
    expect(result.pendingGroupIds).toEqual([]);
    const cached = await cache.get<CachedGpText>(groupCacheKey('stations'));
    expect(cached?.fetchedAtMs).toBe(now());
  });

  it('serves fresh cache on later launches without downloading', async () => {
    const { catalog, fetchImpl, advance } = setup();
    await catalog.load({ groups: ['active'], maxAgeMs: 12 * HOUR });
    advance(6 * HOUR);
    const result = await catalog.load({ groups: ['active'], maxAgeMs: 12 * HOUR });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(result.groupStatus[0]?.source).toBe('cache');
    expect(result.satellites).toHaveLength(2);
  });

  it('refreshes element sources when the cache is older than maxAge', async () => {
    const { catalog, fetchImpl, advance } = setup();
    await catalog.load({ groups: ['active'], maxAgeMs: 12 * HOUR });
    advance(13 * HOUR);
    await catalog.load({ groups: ['active'], maxAgeMs: 12 * HOUR });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('refreshes membership groups once a day, whatever the element interval', async () => {
    const { catalog, fetchImpl, advance } = setup();
    await catalog.load({ groups: ['stations'], maxAgeMs: 2 * HOUR });
    advance(13 * HOUR);
    await catalog.load({ groups: ['stations'], maxAgeMs: 2 * HOUR });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    advance(MEMBERSHIP_MAX_AGE_MS);
    await catalog.load({ groups: ['stations'], maxAgeMs: 2 * HOUR });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('honors the CelesTrak 2-hour floor on manual refresh, and never forces group lists', async () => {
    const { catalog, fetchImpl, advance } = setup();
    await catalog.load({ groups: ['active', 'stations'], maxAgeMs: 12 * HOUR });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    advance(CELESTRAK_MIN_REFETCH_MS - 1);
    await catalog.load({ groups: ['active', 'stations'], maxAgeMs: 12 * HOUR, force: true });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    advance(1);
    await catalog.load({ groups: ['active', 'stations'], maxAgeMs: 12 * HOUR, force: true });
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    expect(fetchImpl).toHaveBeenLastCalledWith(groupUrl('active'), expect.anything());
  });

  it('loads element sources first, then group lists one at a time with a pause between downloads', async () => {
    const events: string[] = [];
    const progress: CatalogLoadResult[] = [];
    const { catalog } = setup({
      staggerMs: 1500,
      sleep: async (ms) => void events.push(`sleep ${ms}`),
      fetchImpl: async (input) => {
        const group = /(?:GROUP|SPECIAL)=([^&]+)/.exec(String(input))?.[1];
        events.push(`fetch ${group}`);
        return okResponse(group === 'active' ? ISS : VANGUARD);
      },
    });
    const result = await catalog.load({
      groups: ['active', 'stations', 'gpz', 'fengyun-1c-debris'],
      maxAgeMs: 12 * HOUR,
      onProgress: (r) => progress.push(r),
    });
    expect(events.slice(0, 2).sort()).toEqual(['fetch active', 'fetch fengyun-1c-debris']);
    expect(events.slice(2)).toEqual(['fetch stations', 'sleep 1500', 'fetch gpz', 'sleep 1500']);
    expect(progress[0]?.pendingGroupIds).toEqual(['stations', 'gpz']);
    expect(progress[0]?.satellites.map((s) => s.noradId).sort((a, b) => a - b)).toEqual([5, 25544]);
    expect(result.pendingGroupIds).toEqual([]);
    expect(result.satellites.find((s) => s.noradId === 5)?.groups).toEqual(['stations', 'gpz', 'fengyun-1c-debris']);
  });

  it('does not pause after group lists served from cache', async () => {
    const sleep = vi.fn(async () => {});
    const { catalog, advance } = setup({ staggerMs: 1500, sleep });
    await catalog.load({ groups: ['stations', 'weather'], maxAgeMs: HOUR });
    expect(sleep).toHaveBeenCalledTimes(2);
    advance(HOUR);
    await catalog.load({ groups: ['stations', 'weather'], maxAgeMs: HOUR });
    expect(sleep).toHaveBeenCalledTimes(2);
  });

  it('falls back to cached data when offline and reports the error', async () => {
    let online = true;
    const { catalog, advance } = setup({
      fetchImpl: async () => {
        if (!online) throw new TypeError('Failed to fetch');
        return okResponse(ISS);
      },
    });
    await catalog.load({ groups: ['active'], maxAgeMs: HOUR });
    online = false;
    advance(5 * HOUR);
    const result = await catalog.load({ groups: ['active'], maxAgeMs: HOUR });
    expect(result.satellites).toHaveLength(1);
    expect(result.groupStatus[0]).toMatchObject({ source: 'cache' });
    expect(result.groupStatus[0]?.error).toMatch(/unreachable/);
  });

  it('falls back to TLEs cached by the previous version when offline with no new cache', async () => {
    const cache = createMemoryStore();
    await cache.set(legacyGroupCacheKey('active'), { text: ISS_TLE, fetchedAtMs: 1_799_990_000_000 });
    const { catalog } = setup({ cache, fetchImpl: async () => Promise.reject(new TypeError('Failed to fetch')) });
    const result = await catalog.load({ groups: ['active'], maxAgeMs: HOUR });
    expect(result.satellites.map((s) => s.noradId)).toEqual([25544]);
    expect(result.groupStatus[0]).toMatchObject({ source: 'cache', fetchedAtMs: 1_799_990_000_000 });
    expect(result.groupStatus[0]?.error).toMatch(/unreachable/);
  });

  it('drops the previous version\'s TLE cache once the new download succeeds', async () => {
    const cache = createMemoryStore();
    await cache.set(legacyGroupCacheKey('active'), { text: ISS_TLE, fetchedAtMs: 1 });
    const { catalog } = setup({ cache });
    await catalog.load({ groups: ['active'], maxAgeMs: HOUR });
    expect(await cache.get(legacyGroupCacheKey('active'))).toBeUndefined();
  });

  it('backs off after CelesTrak refuses a download, across loads, but not after network failures', async () => {
    let status = 403;
    const { catalog, fetchImpl, advance } = setup({
      fetchImpl: async () => (status === 0 ? Promise.reject(new TypeError('Failed to fetch')) : new Response('Forbidden', { status })),
    });
    const first = await catalog.load({ groups: ['starlink'], maxAgeMs: HOUR });
    expect(first.groupStatus[0]?.error).toMatch(/HTTP 403/);
    advance(REFUSED_RETRY_MS - 1);
    const second = await catalog.load({ groups: ['starlink'], maxAgeMs: HOUR });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(second.groupStatus[0]).toMatchObject({ source: 'none', error: expect.stringMatching(/HTTP 403/) });
    advance(1);
    status = 0;
    await catalog.load({ groups: ['starlink'], maxAgeMs: HOUR });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    await catalog.load({ groups: ['starlink'], maxAgeMs: HOUR });
    expect(fetchImpl).toHaveBeenCalledTimes(3);
  });

  it('skips the remaining group lists once CelesTrak is unreachable', async () => {
    const { catalog, fetchImpl } = setup({ fetchImpl: async () => Promise.reject(new TypeError('Failed to fetch')) });
    const result = await catalog.load({ groups: ['active', 'stations', 'weather', 'starlink'], maxAgeMs: HOUR });
    expect(fetchImpl).toHaveBeenCalledTimes(1); // "active" only
    expect(result.groupStatus.map((g) => g.error)).toEqual([
      expect.stringMatching(/unreachable/),
      'not downloaded: CelesTrak unreachable',
      'not downloaded: CelesTrak unreachable',
      'not downloaded: CelesTrak unreachable',
    ]);
  });

  it('reports an empty source when offline with no cache', async () => {
    const { catalog } = setup({ fetchImpl: async () => new Response('', { status: 503 }) });
    const result = await catalog.load({ groups: ['weather'], maxAgeMs: HOUR });
    expect(result.satellites).toHaveLength(0);
    expect(result.groupStatus[0]).toMatchObject({ source: 'none', recordCount: 0 });
    expect(result.groupStatus[0]?.error).toMatch(/HTTP 503/);
  });

  it('merges objects present in several groups and loads extra NORAD ids', async () => {
    const { catalog, fetchImpl } = setup({
      fetchImpl: async (input) => okResponse(String(input).includes('CATNR=5') ? VANGUARD : ISS),
    });
    const result = await catalog.load({ groups: ['stations', 'amateur'], extraNoradIds: [5], maxAgeMs: HOUR });
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    const iss = result.satellites.find((s) => s.noradId === 25544);
    expect(iss?.groups).toEqual(['stations', 'amateur']);
    expect(iss?.filterLeaves).toEqual(['stations', 'amateur']);
    const vanguard = result.satellites.find((s) => s.noradId === 5);
    expect(vanguard).toMatchObject({ category: 'other', groups: [], primaryGroup: null, filterLeaves: ['other:added'] });
    expect(result.extraStatus).toEqual([{ noradId: 5, source: 'network', fetchedAtMs: expect.any(Number), error: null }]);
  });

  it('picks the primary group, color category and filter leaves from the memberships', async () => {
    const { catalog } = setup({
      fetchImpl: async (input) => okResponse(/GROUP=(active|gnss|gps-ops)&/.test(String(input)) ? VANGUARD : ISS),
    });
    const result = await catalog.load({ groups: ['active', 'gnss', 'gps-ops', 'last-30-days'], maxAgeMs: HOUR });
    const vanguard = result.satellites.find((s) => s.noradId === 5);
    // "gnss" is a union of the navigation groups, so the specific one decides.
    expect(vanguard).toMatchObject({ primaryGroup: 'gps-ops', category: 'gnss', filterLeaves: ['gnss', 'gps-ops'] });
    expect(vanguard?.groups).toEqual(['active', 'gnss', 'gps-ops']);
    const onlyActive = await setup({ fetchImpl: async () => okResponse(VANGUARD) }).catalog.load({ groups: ['active'], maxAgeMs: HOUR });
    expect(onlyActive.satellites[0]).toMatchObject({ category: 'other', filterLeaves: ['other:unlisted'] });
  });

  it('loads objects with six-digit catalog numbers, which have no TLE on CelesTrak', async () => {
    const row = 'TANLUOZHE-1 OBJECT A,2026-254A,2026-12-10T06:17:01.713696,14.90775612,.00133047,97.7916,169.1616,168.7170,191.4349,0,U,101330,999,429,.10360611E-3,.964E-5,0';
    const { catalog } = setup({ fetchImpl: async () => okResponse(`${OMM_CSV_HEADER}\n${row}\n`) });
    const result = await catalog.load({ groups: ['last-30-days'], maxAgeMs: HOUR });
    expect(result.satellites).toHaveLength(1);
    expect(result.satellites[0]).toMatchObject({ noradId: 101330, name: 'TANLUOZHE-1 OBJECT A' });
    expect(result.satellites[0]?.tle.line1.startsWith('1 A1330U 26254A   26344.26182539')).toBe(true);
  });

  it('records which source the kept (newest) element set came from', async () => {
    const ISS_NEWER = tleToCsv(
      [
        'ISS (ZARYA)',
        '1 25544U 98067A   19157.50900463  .00003075  00000-0  59442-4 0  9993',
        '2 25544  51.6433  59.2583 0008217  16.4489 347.6017 15.51174618173442',
      ].join('\n'),
    );
    const { catalog } = setup({
      fetchImpl: async (input) => okResponse(String(input).includes('GROUP=amateur') ? ISS_NEWER : tleToCsv(`${ISS_TLE}\n${VANGUARD_TLE}`)),
    });
    const result = await catalog.load({ groups: ['stations', 'amateur'], maxAgeMs: HOUR });
    const iss = result.satellites.find((s) => s.noradId === 25544);
    expect(iss?.tleSourceGroup).toBe('amateur');
    expect(iss?.tle.line1).toContain('19157.50900463');
    expect(result.satellites.find((s) => s.noradId === 5)?.tleSourceGroup).toBe('stations');
  });

  it('shares parsed records between groups that carry the same row', async () => {
    const { catalog } = setup({ fetchImpl: async () => okResponse(ISS) });
    const a = await catalog.load({ groups: ['stations'], maxAgeMs: HOUR });
    const b = await catalog.load({ groups: ['stations', 'amateur'], maxAgeMs: HOUR });
    expect(b.satellites[0]?.tle).toBe(a.satellites[0]?.tle);
  });

  it('marks element sets from individual NORAD id downloads with a null source group', async () => {
    const { catalog } = setup({ fetchImpl: async () => okResponse(VANGUARD) });
    const result = await catalog.load({ groups: [], extraNoradIds: [5], maxAgeMs: HOUR });
    expect(result.satellites[0]?.tleSourceGroup).toBeNull();
  });

  it('shares one download between concurrent loads of the same group', async () => {
    const { catalog, fetchImpl } = setup();
    const [a, b] = await Promise.all([
      catalog.load({ groups: ['stations'], maxAgeMs: HOUR }),
      catalog.load({ groups: ['stations', 'weather'], maxAgeMs: HOUR }),
    ]);
    expect(fetchImpl).toHaveBeenCalledTimes(2); // stations once, weather once
    expect(a.satellites).toHaveLength(2);
    expect(b.groupStatus.map((g) => g.groupId)).toEqual(['stations', 'weather']);
  });

  it('keeps working when the cache store itself fails', async () => {
    const failing: KeyValueStore = {
      get: async () => {
        throw new Error('disk on fire');
      },
      set: async () => {
        throw new Error('disk on fire');
      },
      delete: async () => {},
    };
    const { catalog } = setup({ cache: withMemoryFallback(failing) });
    const result = await catalog.load({ groups: ['stations'], maxAgeMs: HOUR });
    expect(result.satellites).toHaveLength(2);
  });

  it('loads every CelesTrak group by default', async () => {
    const { catalog, fetchImpl } = setup({ fetchImpl: async () => okResponse(ISS) });
    const result = await catalog.load({ maxAgeMs: HOUR });
    expect(result.groupStatus.length).toBeGreaterThan(40);
    expect(fetchImpl).toHaveBeenCalledTimes(result.groupStatus.length);
    expect(result.groupStatus.filter((g) => g.role === 'elements').map((g) => g.groupId)).toEqual([
      'active',
      'analyst',
      'fengyun-1c-debris',
      'iridium-33-debris',
      'cosmos-2251-debris',
    ]);
  });
});

describe('fetchGpText', () => {
  it('maps CelesTrak responses to typed errors', async () => {
    const run = (res: Response | Error) =>
      fetchGpText('https://example.invalid', {
        fetchImpl: async () => {
          if (res instanceof Error) throw res;
          return res;
        },
      });
    await expect(run(new Response('No GP data found', { status: 200 }))).rejects.toMatchObject({ kind: 'empty' });
    await expect(run(new Response('Forbidden', { status: 403 }))).rejects.toMatchObject({ kind: 'http', status: 403 });
    await expect(run(new TypeError('offline'))).rejects.toBeInstanceOf(CelestrakError);
    await expect(run(okResponse(ISS))).resolves.toContain('ZARYA');
  });

  it('times out slow requests', async () => {
    const never: typeof fetch = (_input, init) =>
      new Promise((_resolve, reject) => init?.signal?.addEventListener('abort', () => reject(new Error('aborted'))));
    await expect(fetchGpText('https://example.invalid', { fetchImpl: never, timeoutMs: 10 })).rejects.toMatchObject({
      kind: 'timeout',
    });
  });
});
