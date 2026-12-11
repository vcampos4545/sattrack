/**
 * Satellite catalog types. Everything here is plain serializable data. SGP4
 * state (satellite.js `SatRec`) is derived from `TleRecord` on demand and
 * cached by `satrecFor` in `core/orbit/sgp4.ts`, never stored in React state.
 */

/**
 * Color class of an object, shared by the globe markers, orbit lines and
 * legends. Derived from the object's primary CelesTrak group (see
 * `pickPrimaryGroup` in `services/celestrak-groups.ts`).
 */
export type SatelliteCategory =
  | 'iss'
  | 'stations'
  | 'special'
  | 'gnss'
  | 'weather'
  | 'science'
  | 'amateur'
  | 'comms'
  | 'starlink'
  | 'misc'
  | 'other'
  | 'debris';

/** Tie-break order for search results (earlier first). */
export const CATEGORY_PRIORITY: readonly SatelliteCategory[] = [
  'iss',
  'stations',
  'gnss',
  'weather',
  'science',
  'amateur',
  'comms',
  'starlink',
  'misc',
  'special',
  'other',
  'debris',
];

/**
 * Identifier of a CelesTrak group (see `services/celestrak-groups.ts`): the
 * CelesTrak `GROUP` value (e.g. `stations`) or `SPECIAL` value (e.g. `gpz`).
 */
export type CatalogGroupId = string;

/**
 * Identifier of a leaf of the group filter tree: a CelesTrak group id, or one
 * of the synthetic leaves `other:unlisted` (in no listed group) and
 * `other:added` (added by NORAD id only).
 */
export type FilterLeafId = string;

/** One validated two-line element set, as parsed by `core/orbit/tle-parser.ts`. */
export interface TleRecord {
  /** Object name from the title line, trimmed. `NORAD <id>` when absent. */
  name: string;
  line1: string;
  line2: string;
  /** NORAD catalog number (Alpha-5 decoded). */
  noradId: number;
  /** International designator as written in the TLE (e.g. `98067A`), may be empty. */
  intlDesignator: string;
  /** Element set epoch, UTC ms since the Unix epoch. */
  epochMs: number;
  /** Mean inclination, degrees. */
  inclinationDeg: number;
  /** Mean right ascension of the ascending node, degrees. */
  raanDeg: number;
  /** Mean eccentricity, dimensionless. */
  eccentricity: number;
  /** Mean argument of perigee, degrees. */
  argPerigeeDeg: number;
  /** Mean anomaly, degrees. */
  meanAnomalyDeg: number;
  /** Mean motion, revolutions per day. */
  meanMotionRevPerDay: number;
  /** Orbital period derived from mean motion, minutes. */
  periodMin: number;
  /** B* drag term, 1/earth radii. */
  bstar: number;
}

/** A catalog entry: a TLE plus catalog metadata. */
export interface SatelliteRecord {
  noradId: number;
  name: string;
  category: SatelliteCategory;
  /** CelesTrak groups this object was loaded from. Empty when added by NORAD ID only. */
  groups: CatalogGroupId[];
  /** Group that decides the color and the label shown next to the name, or null. */
  primaryGroup: CatalogGroupId | null;
  /** Filter tree leaves this object belongs to (at least one). Drawn when any of them is shown. */
  filterLeaves: FilterLeafId[];
  tle: TleRecord;
  /**
   * The download `tle` was taken from: a CelesTrak group, or `null` when it
   * came from the individual NORAD id query. When several sources carry the
   * object, this is the one whose element set was kept (newest epoch).
   */
  tleSourceGroup: CatalogGroupId | null;
}

/** Freshness bucket of an element set relative to the evaluation time. */
export type EpochFreshness = 'fresh' | 'aging' | 'stale';

/** Where a group's data came from on the last load. */
export type CatalogSource = 'network' | 'cache' | 'none';

/** Per-group status after a catalog load. */
export interface CatalogGroupStatus {
  groupId: CatalogGroupId;
  /** `elements`: a primary element-set source; `membership`: a group list refreshed daily. */
  role: 'elements' | 'membership';
  source: CatalogSource;
  /** Wall-clock UTC ms when the data was downloaded from CelesTrak, or null if never. */
  fetchedAtMs: number | null;
  recordCount: number;
  /** Count of malformed records that were dropped while parsing. */
  rejectedCount: number;
  /** Network or parse error from this load, if any. Cached data may still be in use. */
  error: string | null;
}
