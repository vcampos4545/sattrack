import { ADDED_LEAF, leafLabel, UNLISTED_LEAF } from '../services/celestrak-groups';
import type { SatelliteCategory, SatelliteRecord } from '../types/satellite';

/**
 * One color per category, shared by the globe markers, orbit lines, legends
 * and filters so a category reads the same everywhere.
 */
export const CATEGORY_COLORS: Record<SatelliteCategory, string> = {
  iss: '#ffffff',
  stations: '#ff8a00',
  special: '#c44dff',
  gnss: '#1ad1ff',
  weather: '#2bff4f',
  science: '#00ffe0',
  amateur: '#ffa3ec',
  comms: '#ff2fa0',
  starlink: '#3f6fff',
  misc: '#ff2a2a',
  other: '#ffee00',
  debris: '#a8743f',
};

/**
 * Short label of the group an object is shown under (its primary group),
 * for lists and tooltips next to the category color.
 */
export function recordGroupLabel(record: SatelliteRecord): string {
  if (record.primaryGroup) return leafLabel(record.primaryGroup);
  return leafLabel(record.groups.length > 0 ? UNLISTED_LEAF : ADDED_LEAF);
}
