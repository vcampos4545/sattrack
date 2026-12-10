/**
 * What the UI shows about the element set behind a catalog record: the TLE
 * text, its epoch, and which CelesTrak query it came from and when that
 * download happened. Downloads are OMM CSV; the TLE is the one
 * `core/orbit/omm.ts` wrote from it (CelesTrak publishes no TLE for six-digit
 * catalog numbers, so this is the only TLE some objects have). Reads only data the catalog already
 * loaded; it never fetches anything.
 */
import type {
  CatalogGroupId,
  CatalogGroupStatus,
  CatalogSource,
  SatelliteRecord,
} from '../types/satellite';
import { catalogNumberUrl, groupUrl } from './celestrak';
import { findGroupDefinition } from './celestrak-groups';
import type { ExtraObjectStatus } from './satellite-catalog';

export interface ElementSetInfo {
  /** The element set in TLE form: title line, line 1, line 2. */
  text: string;
  epochMs: number;
  /** Human label of the download, e.g. `CelesTrak GP, group "Space Stations" (OMM CSV)`. */
  sourceLabel: string;
  /** The CelesTrak query the element set came from. */
  url: string;
  /** Wall-clock UTC ms of that download, or null when unknown. */
  fetchedAtMs: number | null;
  /** Whether the last catalog load got this source from the network or the local cache. */
  servedFrom: CatalogSource;
  /** Error from the last refresh of this source, when it fell back to the cache. */
  refreshError: string | null;
}

export function describeElementSet(
  record: SatelliteRecord,
  groupStatus: readonly CatalogGroupStatus[],
  extraStatus: readonly ExtraObjectStatus[],
): ElementSetInfo | null {
  const { tle } = record;
  if (!tle?.line1 || !tle.line2) return null;
  const group: CatalogGroupId | null = record.tleSourceGroup ?? null;
  const status = group
    ? groupStatus.find((g) => g.groupId === group)
    : extraStatus.find((e) => e.noradId === record.noradId);
  return {
    text: `${tle.name}\n${tle.line1}\n${tle.line2}`,
    epochMs: tle.epochMs,
    sourceLabel: `${group ? `CelesTrak GP, group "${findGroupDefinition(group)?.label ?? group}"` : `CelesTrak GP, NORAD ${record.noradId}`} (OMM CSV)`,
    url: group ? groupUrl(group) : catalogNumberUrl(record.noradId),
    fetchedAtMs: status?.fetchedAtMs ?? null,
    servedFrom: status?.source ?? 'none',
    refreshError: status?.error ?? null,
  };
}
