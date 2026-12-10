/**
 * Satellite catalog service: download, validate, cache and merge GP data.
 *
 * What is downloaded: every group in `celestrak-groups.ts` (OMM CSV, see
 * `celestrak.ts`), plus objects added individually by NORAD id.
 *
 * Request pattern (CelesTrak's usage policy is a hard constraint: no source is
 * downloaded more than once per 2 hours, and never dozens at once):
 * - Element sources (`role: 'elements'`: "active", the three debris groups,
 *   "analyst") and individual NORAD ids load first, in parallel (5 requests
 *   plus one per added id). They follow the user's auto-refresh interval;
 *   "Refresh now" (`force`) re-downloads them once they are 2 hours old.
 * - Membership groups (the other ~44) are refreshed once a day
 *   (`MEMBERSHIP_MAX_AGE_MS`, or the auto-refresh interval if that is longer)
 *   and never by "Refresh now". They download one at a time through a single
 *   queue shared by every load, with `membershipStaggerMs` between requests,
 *   after the element sources are already on screen. Each group's cache entry
 *   is timestamped separately, so later refreshes stay spread out too.
 * - On a typical launch everything is cached and nothing is downloaded.
 * - When a download fails without an answer from CelesTrak (offline), the
 *   rest of that load's group lists are skipped; the bootstrap retries.
 *
 * Load policy, per source:
 * 1. Read the cached text and its download time from the cache store.
 * 2. Use the cache as-is when it is younger than the source's max age.
 * 3. Otherwise download. `force` skips step 2 for element sources but still
 *    honors CelesTrak's 2-hour floor (`CELESTRAK_MIN_REFETCH_MS`).
 * 4. If the download fails, fall back to the cached copy (offline mode) and
 *    report the error alongside it. When CelesTrak itself refused it (HTTP
 *    error such as a 403 rate limit), the source is not asked for again for
 *    `REFUSED_RETRY_MS`, even across page reloads (manual refresh excepted). Without a cache, a TLE copy left by an
 *    older version of the app is used if there is one; otherwise the source
 *    is empty.
 *
 * Freshness here is measured with the wall clock (`wallClock`), never the
 * simulation clock: it is about when data was downloaded, not about which
 * instant is being displayed.
 *
 * Every record passes `parseOmmCsv` validation and SGP4 initialization
 * before it is returned; rejects are counted, logged and dropped. Groups
 * overlap heavily, so parsed rows and SGP4 checks are memoized: each distinct
 * row is parsed and checked once, and every group holding it shares the same
 * `TleRecord` object.
 *
 * Concurrent loads of the same source share one in-flight request, so
 * overlapping callers (React StrictMode double effects, an object added while
 * a load runs) never download the same data twice.
 */
import { parseOmmCsv } from '../core/orbit/omm';
import { createSatrec } from '../core/orbit/sgp4';
import { parseTleText } from '../core/orbit/tle-parser';
import type {
  CatalogGroupId,
  CatalogGroupStatus,
  CatalogSource,
  SatelliteRecord,
  TleRecord,
} from '../types/satellite';
import { CELESTRAK_MIN_REFETCH_MS, catalogNumberUrl, CelestrakError, fetchGpText, groupUrl } from './celestrak';
import {
  CATALOG_GROUPS,
  filterLeavesFor,
  findGroupDefinition,
  groupCategory,
  pickPrimaryGroup,
  type CatalogGroupDefinition,
} from './celestrak-groups';
import type { KeyValueStore } from './storage';

/** NORAD id of the ISS (ZARYA), given its own color. */
export const ISS_NORAD_ID = 25544;

/** Membership groups are re-downloaded at most this often (unless auto-refresh is longer). */
export const MEMBERSHIP_MAX_AGE_MS = 24 * 3_600_000;
/** Default gap between consecutive membership downloads. */
export const MEMBERSHIP_STAGGER_MS = 1_500;
/** Default minimum time between progress callbacks while membership groups download. */
export const PROGRESS_INTERVAL_MS = 2_500;
/**
 * After CelesTrak answers a download with an error (HTTP 403 rate limit, 5xx,
 * "No GP data found"), the source is not asked for again for this long, even
 * across page reloads. Network failures (offline) are not counted.
 */
export const REFUSED_RETRY_MS = 15 * 60 * 1000;

export interface CachedGpText {
  text: string;
  /** Wall-clock UTC ms of the download. */
  fetchedAtMs: number;
}

export interface CatalogLoadOptions {
  /** Groups to load (ids from `celestrak-groups.ts`). Default: every group. */
  groups?: readonly CatalogGroupId[];
  /** Objects added individually by NORAD id. */
  extraNoradIds?: readonly number[];
  /** Element sources and NORAD ids: cached data younger than this is used without downloading, ms. */
  maxAgeMs: number;
  /** Membership groups: same, ms. Default: the larger of `maxAgeMs` and `MEMBERSHIP_MAX_AGE_MS`. */
  membershipMaxAgeMs?: number;
  /** Manual refresh: download element sources older than CelesTrak's 2-hour floor. */
  force?: boolean;
  signal?: AbortSignal;
  /** Partial results while membership groups are still downloading. */
  onProgress?(result: CatalogLoadResult): void;
}

export interface ExtraObjectStatus {
  noradId: number;
  source: CatalogSource;
  fetchedAtMs: number | null;
  error: string | null;
}

export interface CatalogLoadResult {
  satellites: SatelliteRecord[];
  groupStatus: CatalogGroupStatus[];
  extraStatus: ExtraObjectStatus[];
  /** Membership groups still waiting for their download (empty in the final result). */
  pendingGroupIds: CatalogGroupId[];
  /** Wall-clock ms when this load (or progress step) finished. */
  loadedAtMs: number;
}

export interface CatalogLogger {
  info(msg: string, ...args: unknown[]): void;
  warn(msg: string, ...args: unknown[]): void;
}

export interface SatelliteCatalogDeps {
  cache: KeyValueStore;
  fetchImpl?: typeof fetch;
  wallClock?: () => number;
  logger?: CatalogLogger;
  /** Gap between consecutive membership downloads, ms. */
  membershipStaggerMs?: number;
  /** Minimum time between progress callbacks, ms. */
  progressIntervalMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

export interface SatelliteCatalog {
  load(opts: CatalogLoadOptions): Promise<CatalogLoadResult>;
}

export const groupCacheKey = (id: CatalogGroupId) => `gp:group:${id}`;
export const catalogNumberCacheKey = (id: number) => `gp:catnr:${id}`;
/** Cache keys written by versions that downloaded `FORMAT=tle`. Read only as an offline fallback. */
export const legacyGroupCacheKey = (id: CatalogGroupId) => `tle:group:${id}`;
export const legacyCatalogNumberCacheKey = (id: number) => `tle:catnr:${id}`;
const refusalKey = (spec: { key: string }) => `${spec.key}:refused`;
const LEGACY_GROUPS = new Set(['stations', 'weather', 'gps-ops', 'amateur', 'science', 'starlink', 'active']);

interface SourceSpec {
  label: string;
  key: string;
  legacyKey?: string;
  url: string;
  maxAgeMs: number;
  force: boolean;
}

interface SourceResult {
  records: TleRecord[];
  rejectedCount: number;
  source: CatalogSource;
  fetchedAtMs: number | null;
  error: string | null;
  /** A download was attempted (successful or not). */
  attempted: boolean;
  /** The attempt failed without an answer from CelesTrak (offline, timeout). */
  unreachable?: boolean;
}

const EMPTY: SourceResult = { records: [], rejectedCount: 0, source: 'none', fetchedAtMs: null, error: null, attempted: false };

const collator = new Intl.Collator('en');
const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Builds catalog records from per-source results. Exported for tests. */
export function mergeSources(
  groups: readonly { def: CatalogGroupDefinition; result: SourceResult }[],
  extras: readonly SourceResult[],
): SatelliteRecord[] {
  // Merge by NORAD id. When sources disagree, keep the newest epoch.
  const merged = new Map<number, { tle: TleRecord; source: CatalogGroupId | null; groups: CatalogGroupId[] }>();
  const add = (tle: TleRecord, group: CatalogGroupId | null) => {
    const existing = merged.get(tle.noradId);
    if (!existing) {
      merged.set(tle.noradId, { tle, source: group, groups: group ? [group] : [] });
      return;
    }
    if (group && !existing.groups.includes(group)) existing.groups.push(group);
    if (tle.epochMs > existing.tle.epochMs) {
      existing.tle = tle;
      existing.source = group;
    }
  };
  for (const { def, result } of groups) for (const tle of result.records) add(tle, def.id);
  for (const r of extras) for (const tle of r.records) add(tle, null);

  const out: SatelliteRecord[] = [];
  for (const { tle, source, groups: memberOf } of merged.values()) {
    const primaryGroup = pickPrimaryGroup(memberOf);
    const primaryDef = primaryGroup ? findGroupDefinition(primaryGroup) : undefined;
    out.push({
      noradId: tle.noradId,
      name: tle.name,
      category: tle.noradId === ISS_NORAD_ID ? 'iss' : primaryDef ? groupCategory(primaryDef) : 'other',
      groups: memberOf,
      primaryGroup,
      filterLeaves: filterLeavesFor(memberOf),
      tle,
      tleSourceGroup: source,
    });
  }
  return out.sort((a, b) => collator.compare(a.name, b.name));
}

export function createSatelliteCatalog(deps: SatelliteCatalogDeps): SatelliteCatalog {
  const wallClock = deps.wallClock ?? (() => Date.now());
  const sleep = deps.sleep ?? defaultSleep;
  const staggerMs = deps.membershipStaggerMs ?? MEMBERSHIP_STAGGER_MS;
  const progressIntervalMs = deps.progressIntervalMs ?? PROGRESS_INTERVAL_MS;
  const log: CatalogLogger = deps.logger ?? {
    info: (m, ...a) => console.info(`[catalog] ${m}`, ...a),
    warn: (m, ...a) => console.warn(`[catalog] ${m}`, ...a),
  };

  // Parsed rows: raw CSV row -> record (or the reason it was rejected). Kept
  // for rows seen in the current and the previous load, so it cannot grow
  // without bound across refreshes.
  let rowsPrev = new Map<string, TleRecord | Error>();
  let rowsCur = new Map<string, TleRecord | Error>();
  const rowMemo = {
    get(line: string) {
      let v = rowsCur.get(line);
      if (v === undefined) {
        v = rowsPrev.get(line);
        if (v !== undefined) rowsCur.set(line, v);
      }
      return v;
    },
    set(line: string, v: TleRecord | Error) {
      rowsCur.set(line, v);
      return this;
    },
  };
  const rotateRowMemo = () => {
    rowsPrev = rowsCur;
    rowsCur = new Map();
  };
  /** SGP4 initialization result per record object: null = ok, else the error. */
  const sgp4Checked = new WeakMap<TleRecord, string | null>();
  /** Parsed result per cache entry, so an unchanged cached source is not re-parsed. */
  const parsedBySource = new Map<string, { fetchedAtMs: number; records: TleRecord[]; rejectedCount: number }>();

  function validate(label: string, text: string, legacy = false): { records: TleRecord[]; rejectedCount: number } {
    const { records, errors } = legacy ? parseTleText(text) : parseOmmCsv(text, rowMemo);
    const valid: TleRecord[] = [];
    let rejected = errors.length;
    const warnings: string[] = errors.map((e) => `line ${e.line}: ${e.message}`);
    for (const r of records) {
      let err = sgp4Checked.get(r);
      if (err === undefined) {
        try {
          createSatrec(r);
          err = null;
        } catch (e) {
          err = (e as Error).message;
        }
        sgp4Checked.set(r, err);
      }
      if (err === null) valid.push(r);
      else {
        rejected++;
        warnings.push(`${r.name} (${r.noradId}) rejected: ${err}`);
      }
    }
    if (warnings.length) {
      log.warn(`${label}: ${warnings.length} record(s) rejected: ${warnings.slice(0, 5).join('; ')}${warnings.length > 5 ? '; ...' : ''}`);
    }
    return { records: valid, rejectedCount: rejected };
  }

  function parseCached(spec: SourceSpec, entry: CachedGpText) {
    const memo = parsedBySource.get(spec.key);
    if (memo && memo.fetchedAtMs === entry.fetchedAtMs) return memo;
    const parsed = { fetchedAtMs: entry.fetchedAtMs, ...validate(spec.label, entry.text) };
    parsedBySource.set(spec.key, parsed);
    return parsed;
  }

  async function readCache(spec: SourceSpec): Promise<CachedGpText | undefined> {
    try {
      return await deps.cache.get<CachedGpText>(spec.key);
    } catch (err) {
      log.warn(`${spec.label}: cache read failed`, err);
      return undefined;
    }
  }

  function isDue(spec: SourceSpec, cached: CachedGpText | undefined): boolean {
    const age = cached ? wallClock() - cached.fetchedAtMs : Number.POSITIVE_INFINITY;
    return spec.force ? age >= CELESTRAK_MIN_REFETCH_MS : age >= spec.maxAgeMs;
  }

  const inflight = new Map<string, Promise<SourceResult>>();

  function loadSource(spec: SourceSpec, signal?: AbortSignal): Promise<SourceResult> {
    const flightKey = `${spec.key}|${spec.force ? 'force' : spec.maxAgeMs}`;
    let promise = inflight.get(flightKey);
    if (!promise) {
      promise = loadSourceUncached(spec, signal).finally(() => inflight.delete(flightKey));
      inflight.set(flightKey, promise);
    }
    return promise;
  }

  /** Serves the cache (or nothing) for a source that is not downloaded this time, with `error`. */
  async function fromCache(spec: SourceSpec, cached: CachedGpText | undefined, error: string | null, attempted: boolean, message?: string) {
    if (cached) {
      if (message) log.warn(`${spec.label}: ${message}, using cached data`);
      return { ...parseCached(spec, cached), source: 'cache' as const, error, attempted };
    }
    const legacy = error ? await readLegacy(spec) : undefined;
    if (legacy) {
      log.warn(`${spec.label}: ${message ?? 'download failed'}, using TLE data cached by an older version`);
      return { ...validate(spec.label, legacy.text, true), source: 'cache' as const, fetchedAtMs: legacy.fetchedAtMs, error, attempted };
    }
    if (message) log.warn(`${spec.label}: no data available: ${message}`);
    return { ...EMPTY, error, attempted };
  }

  async function loadSourceUncached(spec: SourceSpec, signal?: AbortSignal): Promise<SourceResult> {
    const cached = await readCache(spec);
    if (!isDue(spec, cached)) {
      const entry = cached as CachedGpText;
      return { ...parseCached(spec, entry), source: 'cache', error: null, attempted: false };
    }
    // CelesTrak refused this source recently (rate limit, server error):
    // wait out the back-off instead of asking again on every page load.
    const refused = spec.force ? undefined : await readRefusal(spec);
    if (refused && wallClock() - refused.atMs < REFUSED_RETRY_MS) {
      return fromCache(spec, cached, refused.error, false);
    }
    try {
      const text = await fetchGpText(spec.url, { fetchImpl: deps.fetchImpl, signal });
      const entry: CachedGpText = { text, fetchedAtMs: wallClock() };
      const parsed = validate(spec.label, text);
      if (parsed.records.length === 0) throw new Error('download contained no valid element sets');
      parsedBySource.set(spec.key, { fetchedAtMs: entry.fetchedAtMs, ...parsed });
      try {
        await deps.cache.set(spec.key, entry);
        if (refused) await deps.cache.delete(refusalKey(spec));
        if (spec.legacyKey) await deps.cache.delete(spec.legacyKey);
      } catch (err) {
        log.warn(`${spec.label}: cache write failed`, err);
      }
      log.info(`${spec.label}: downloaded ${parsed.records.length} element sets`);
      return { ...parsed, source: 'network', fetchedAtMs: entry.fetchedAtMs, error: null, attempted: true };
    } catch (err) {
      const message = (err as Error).message;
      // Only answers from CelesTrak count; being offline never reaches it.
      if (err instanceof CelestrakError && (err.kind === 'http' || err.kind === 'empty')) {
        try {
          await deps.cache.set(refusalKey(spec), { atMs: wallClock(), error: message });
        } catch {
          // Best effort.
        }
      }
      const result = await fromCache(spec, cached, message, true, cached ? `refresh failed (${message})` : message);
      const unreachable = err instanceof CelestrakError && (err.kind === 'network' || err.kind === 'timeout');
      return { ...result, unreachable };
    }
  }

  async function readRefusal(spec: SourceSpec): Promise<{ atMs: number; error: string } | undefined> {
    try {
      return await deps.cache.get<{ atMs: number; error: string }>(refusalKey(spec));
    } catch {
      return undefined;
    }
  }

  async function readLegacy(spec: SourceSpec): Promise<CachedGpText | undefined> {
    if (!spec.legacyKey) return undefined;
    try {
      return await deps.cache.get<CachedGpText>(spec.legacyKey);
    } catch {
      return undefined;
    }
  }

  /** Cached state of a source without downloading: the result to show now, and whether it is due. */
  async function peekSource(spec: SourceSpec): Promise<{ result: SourceResult; due: boolean }> {
    const cached = await readCache(spec);
    const due = isDue(spec, cached);
    if (!cached) return { result: EMPTY, due };
    return { result: { ...parseCached(spec, cached), source: 'cache', error: null, attempted: false }, due };
  }

  // One queue for membership downloads across all loads: one request at a
  // time, and a pause after each one that actually went to the network.
  let queueTail: Promise<unknown> = Promise.resolve();
  function enqueue(task: () => Promise<SourceResult>): Promise<SourceResult> {
    const run = queueTail.then(task);
    queueTail = run.then(
      (r) => (r.attempted && staggerMs > 0 ? sleep(staggerMs) : undefined),
      () => undefined,
    );
    return run;
  }

  const groupSpec = (def: CatalogGroupDefinition, maxAgeMs: number, force: boolean): SourceSpec => ({
    label: `group ${def.id}`,
    key: groupCacheKey(def.id),
    legacyKey: LEGACY_GROUPS.has(def.id) ? legacyGroupCacheKey(def.id) : undefined,
    url: groupUrl(def.id),
    maxAgeMs,
    force,
  });

  return {
    async load(opts) {
      const ids = opts.groups ? [...new Set(opts.groups)] : CATALOG_GROUPS.map((d) => d.id);
      const defs = ids.map((id) => {
        const def = findGroupDefinition(id);
        if (!def) throw new Error(`Unknown catalog group: ${id}`);
        return def;
      });
      const extraIds = [...new Set(opts.extraNoradIds ?? [])];
      const membershipMaxAgeMs = opts.membershipMaxAgeMs ?? Math.max(opts.maxAgeMs, MEMBERSHIP_MAX_AGE_MS);
      const force = opts.force ?? false;

      const results = new Map<CatalogGroupId, SourceResult>();
      /** Membership groups due for download and not done yet. */
      const pendingSet = new Set<CatalogGroupId>();
      let extraResults: SourceResult[] = [];

      const build = (): CatalogLoadResult => {
        const groupResults = defs.map((def) => ({ def, result: results.get(def.id) ?? EMPTY }));
        return {
          satellites: mergeSources(groupResults, extraResults),
          groupStatus: groupResults.map(({ def, result: r }) => ({
            groupId: def.id,
            role: def.role,
            source: r.source,
            fetchedAtMs: r.fetchedAtMs,
            recordCount: r.records.length,
            rejectedCount: r.rejectedCount,
            error: r.error,
          })),
          extraStatus: extraResults.map((r, i) => ({
            noradId: extraIds[i]!,
            source: r.source,
            fetchedAtMs: r.fetchedAtMs,
            error: r.error,
          })),
          pendingGroupIds: defs.filter((d) => pendingSet.has(d.id)).map((d) => d.id),
          loadedAtMs: wallClock(),
        };
      };

      // Phase 1: element sources and NORAD ids (downloaded when due), and
      // whatever membership groups the cache holds.
      await Promise.all([
        Promise.all(
          extraIds.map((id) =>
            loadSource(
              {
                label: `NORAD ${id}`,
                key: catalogNumberCacheKey(id),
                legacyKey: legacyCatalogNumberCacheKey(id),
                url: catalogNumberUrl(id),
                maxAgeMs: opts.maxAgeMs,
                force,
              },
              opts.signal,
            ),
          ),
        ).then((r) => {
          extraResults = r;
        }),
        ...defs.map(async (def) => {
          if (def.role === 'elements') {
            results.set(def.id, await loadSource(groupSpec(def, opts.maxAgeMs, force), opts.signal));
            return;
          }
          const { result, due } = await peekSource(groupSpec(def, membershipMaxAgeMs, false));
          results.set(def.id, result);
          if (due) pendingSet.add(def.id);
        }),
      ]);
      // Page order for the queue.
      const pending = defs.filter((d) => pendingSet.has(d.id));
      // Once CelesTrak is unreachable (offline), the remaining group lists
      // would only fail one by one; they wait for the next retry instead.
      let unreachable = [...results.values(), ...extraResults].some((r) => r.unreachable);
      if (pending.length === 0) {
        rotateRowMemo();
        return build();
      }

      // Phase 2: membership groups that are due, one at a time.
      let lastEmit = wallClock();
      opts.onProgress?.(build());
      await Promise.all(
        pending.map((def) =>
          enqueue(async () => {
            const current = results.get(def.id) ?? EMPTY;
            if (opts.signal?.aborted) return { ...current, attempted: false };
            if (unreachable) return { ...current, error: 'not downloaded: CelesTrak unreachable', attempted: false };
            return loadSource(groupSpec(def, membershipMaxAgeMs, false), opts.signal);
          }).then((r) => {
            if (r.unreachable) unreachable = true;
            results.set(def.id, r);
            pendingSet.delete(def.id);
            if (pendingSet.size > 0 && wallClock() - lastEmit >= progressIntervalMs) {
              lastEmit = wallClock();
              opts.onProgress?.(build());
            }
          }),
        ),
      );
      rotateRowMemo();
      return build();
    },
  };
}
