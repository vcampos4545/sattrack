/**
 * CelesTrak's GP element-set groups, as static data.
 *
 * Source: https://celestrak.org/NORAD/elements/ ("CelesTrak: Current GP
 * Element Sets"), read on 2026-12-10. Sections and groups are listed in the
 * page's order. The page is not scraped at runtime; when CelesTrak adds or
 * renames a group, update this table.
 *
 * Left out on purpose:
 * - "Movers" (Communications): a table page only, with no GP query.
 * - Supplemental GP (SupGP) data: operator-provided ephemerides, a different
 *   product from the GP catalog.
 *
 * Roles, which decide how often a group is downloaded (see
 * `services/satellite-catalog.ts`):
 * - `elements`: the element-set sources. "Active Satellites" carries nearly
 *   every object; the three debris groups and "Analyst Satellites" carry
 *   objects that are not in it. Refreshed on the user's auto-refresh interval
 *   and by "Refresh now".
 * - `membership`: every other group. Its objects are almost all in "active"
 *   already; the download is kept for which objects belong to the group (and
 *   for the few inactive objects some groups carry, such as rocket bodies in
 *   "visual"). Refreshed once a day.
 */
import type { CatalogGroupId, FilterLeafId, SatelliteCategory } from '../types/satellite';

export type CatalogSectionId = 'special' | 'weather' | 'comms' | 'navigation' | 'science' | 'misc' | 'other';

export interface CatalogSection {
  id: CatalogSectionId;
  label: string;
  /** Color class of groups in this section unless a group overrides it. */
  category: SatelliteCategory;
}

export interface CatalogGroupDefinition {
  /** CelesTrak `GROUP` (or `SPECIAL`) value. Unique. */
  id: CatalogGroupId;
  label: string;
  section: CatalogSectionId;
  /** Query parameter that selects the group: `GROUP` for most, `SPECIAL` for the GEO protected zone lists. */
  param: 'GROUP' | 'SPECIAL';
  role: 'elements' | 'membership';
  /**
   * Shown as a filter leaf. False only for "Active Satellites": it spans every
   * section, so as a leaf it would keep almost everything drawn whatever else
   * is hidden. Its objects that are in no other group get the synthetic
   * "Not in any listed group" leaf instead.
   */
  filter: boolean;
  /**
   * The group cuts across the others by definition: launch date, brightness,
   * orbit regime, a union of other groups, or a payload or service hosted on
   * satellites that belong elsewhere (SARSAT and ARGOS repeaters ride on GPS,
   * Galileo and weather satellites; SatNOGS lists what its ground stations
   * track). It never decides an object's color when the object is also in a
   * more specific group.
   */
  crossCutting?: boolean;
  /** Color class override; defaults to the section's. */
  category?: SatelliteCategory;
}

export const CATALOG_SECTIONS: readonly CatalogSection[] = [
  { id: 'special', label: 'Special-Interest', category: 'special' },
  { id: 'weather', label: 'Weather & Earth Resources', category: 'weather' },
  { id: 'comms', label: 'Communications', category: 'comms' },
  { id: 'navigation', label: 'Navigation', category: 'gnss' },
  { id: 'science', label: 'Scientific', category: 'science' },
  { id: 'misc', label: 'Miscellaneous', category: 'misc' },
  { id: 'other', label: 'Other', category: 'other' },
];

const g = (
  section: CatalogSectionId,
  id: string,
  label: string,
  extra: Partial<Omit<CatalogGroupDefinition, 'id' | 'label' | 'section'>> = {},
): CatalogGroupDefinition => ({ id, label, section, param: 'GROUP', role: 'membership', filter: true, ...extra });

export const CATALOG_GROUPS: readonly CatalogGroupDefinition[] = [
  // Special-Interest Satellites
  g('special', 'last-30-days', "Last 30 Days' Launches", { crossCutting: true }),
  g('special', 'stations', 'Space Stations', { category: 'stations' }),
  g('special', 'visual', '100 (or so) Brightest', { crossCutting: true }),
  // Objects only in "active" are filtered under Other's "Not in any listed group", so they take its color.
  g('special', 'active', 'Active Satellites', { role: 'elements', filter: false, crossCutting: true, category: 'other' }),
  g('special', 'analyst', 'Analyst Satellites', { role: 'elements' }),
  g('special', 'fengyun-1c-debris', 'Chinese ASAT Test Debris (FENGYUN 1C)', { role: 'elements', category: 'debris' }),
  g('special', 'iridium-33-debris', 'IRIDIUM 33 Debris', { role: 'elements', category: 'debris' }),
  g('special', 'cosmos-2251-debris', 'COSMOS 2251 Debris', { role: 'elements', category: 'debris' }),
  // Weather & Earth Resources Satellites
  g('weather', 'weather', 'Weather'),
  g('weather', 'resource', 'Earth Resources'),
  g('weather', 'sar', 'Synthetic Aperture Radar'),
  g('weather', 'sarsat', 'Search & Rescue (SARSAT)', { crossCutting: true }),
  g('weather', 'dmc', 'Disaster Monitoring'),
  g('weather', 'tdrss', 'Tracking and Data Relay Satellite System (TDRSS)'),
  g('weather', 'argos', 'ARGOS Data Collection System', { crossCutting: true }),
  g('weather', 'planet', 'Planet'),
  g('weather', 'spire', 'Spire'),
  // Communications Satellites
  g('comms', 'geo', 'Active Geosynchronous', { crossCutting: true }),
  g('comms', 'gpz', 'GEO Protected Zone', { param: 'SPECIAL', crossCutting: true }),
  g('comms', 'gpz-plus', 'GEO Protected Zone Plus', { param: 'SPECIAL', crossCutting: true }),
  g('comms', 'intelsat', 'Intelsat'),
  g('comms', 'ses', 'SES'),
  g('comms', 'eutelsat', 'Eutelsat'),
  g('comms', 'telesat', 'Telesat'),
  g('comms', 'starlink', 'Starlink', { category: 'starlink' }),
  g('comms', 'oneweb', 'OneWeb'),
  g('comms', 'qianfan', 'Qianfan'),
  g('comms', 'hulianwang', 'Hulianwang Digui'),
  g('comms', 'kuiper', 'Kuiper'),
  g('comms', 'iridium-NEXT', 'Iridium NEXT'),
  g('comms', 'orbcomm', 'Orbcomm'),
  g('comms', 'globalstar', 'Globalstar'),
  g('comms', 'amateur', 'Amateur Radio', { category: 'amateur' }),
  g('comms', 'satnogs', 'SatNOGS', { category: 'amateur', crossCutting: true }),
  g('comms', 'x-comm', 'Experimental Comm'),
  g('comms', 'other-comm', 'Other Comm'),
  // Navigation Satellites
  g('navigation', 'gnss', 'GNSS', { crossCutting: true }),
  g('navigation', 'gps-ops', 'GPS Operational'),
  g('navigation', 'glo-ops', 'GLONASS Operational'),
  g('navigation', 'galileo', 'Galileo'),
  g('navigation', 'beidou', 'Beidou'),
  g('navigation', 'sbas', 'Satellite-Based Augmentation System (WAAS/EGNOS/MSAS)'),
  // Scientific Satellites
  g('science', 'science', 'Space & Earth Science'),
  g('science', 'geodetic', 'Geodetic'),
  g('science', 'engineering', 'Engineering'),
  g('science', 'education', 'Education'),
  // Miscellaneous Satellites
  g('misc', 'military', 'Miscellaneous Military'),
  g('misc', 'radar', 'Radar Calibration'),
  g('misc', 'cubesat', 'CubeSats'),
];

/** Synthetic filter leaf: objects in "active" (or another non-filter group) but no listed group. */
export const UNLISTED_LEAF: FilterLeafId = 'other:unlisted';
/** Synthetic filter leaf: objects added by NORAD id that are in no downloaded group. */
export const ADDED_LEAF: FilterLeafId = 'other:added';

export interface FilterLeaf {
  id: FilterLeafId;
  label: string;
  category: SatelliteCategory;
  /** Its objects take their color from another group (see `pickPrimaryGroup`). */
  crossCutting: boolean;
}

export interface FilterSection {
  id: CatalogSectionId;
  label: string;
  category: SatelliteCategory;
  leaves: FilterLeaf[];
}

const groupById = new Map(CATALOG_GROUPS.map((d) => [d.id, d]));
const sectionById = new Map(CATALOG_SECTIONS.map((s) => [s.id, s]));

export function findGroupDefinition(id: CatalogGroupId): CatalogGroupDefinition | undefined {
  return groupById.get(id);
}

export function groupCategory(def: CatalogGroupDefinition): SatelliteCategory {
  return def.category ?? sectionById.get(def.section)!.category;
}

/** The filter tree: sections with their leaves, in CelesTrak's page order, then "Other". */
export const FILTER_TREE: readonly FilterSection[] = CATALOG_SECTIONS.map((s) => ({
  id: s.id,
  label: s.label,
  category: s.category,
  leaves:
    s.id === 'other'
      ? [
          { id: UNLISTED_LEAF, label: 'Not in any listed group', category: 'other' as const, crossCutting: false },
          { id: ADDED_LEAF, label: 'Added by NORAD ID', category: 'other' as const, crossCutting: false },
        ]
      : CATALOG_GROUPS.filter((d) => d.section === s.id && d.filter).map((d) => ({
          id: d.id,
          label: d.label,
          category: groupCategory(d),
          crossCutting: d.crossCutting ?? false,
        })),
})).filter((s) => s.leaves.length > 0);

export const ALL_FILTER_LEAVES: readonly FilterLeafId[] = FILTER_TREE.flatMap((s) => s.leaves.map((l) => l.id));

const leafLabels = new Map(FILTER_TREE.flatMap((s) => s.leaves.map((l) => [l.id, l.label] as const)));

/** Human label of a filter leaf or group id. */
export function leafLabel(id: FilterLeafId): string {
  return leafLabels.get(id) ?? groupById.get(id)?.label ?? id;
}

/**
 * Picks the group that decides an object's color and label: the first of its
 * groups in page order that is not cross-cutting, else the first cross-cutting
 * one, else null.
 */
export function pickPrimaryGroup(groups: Iterable<CatalogGroupId>): CatalogGroupId | null {
  const set = new Set(groups);
  let fallback: CatalogGroupId | null = null;
  for (const def of CATALOG_GROUPS) {
    if (!set.has(def.id)) continue;
    if (!def.crossCutting) return def.id;
    fallback ??= def.id;
  }
  return fallback;
}

/** Filter leaves of an object with these group memberships. Never empty. */
export function filterLeavesFor(groups: readonly CatalogGroupId[]): FilterLeafId[] {
  const leaves = groups.filter((id) => groupById.get(id)?.filter);
  if (leaves.length > 0) return leaves;
  return [groups.length > 0 ? UNLISTED_LEAF : ADDED_LEAF];
}
