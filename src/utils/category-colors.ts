import { ADDED_LEAF, leafLabel, UNLISTED_LEAF } from '../services/celestrak-groups';
import type { SatelliteCategory, SatelliteRecord } from '../types/satellite';

/**
 * One color per category, shared by the globe markers, orbit lines, legends
 * and filters so a category reads the same everywhere.
 */
export const CATEGORY_COLORS: Record<SatelliteCategory, string> = {
  iss: '#ffd166',
  stations: '#f4a261',
  gnss: '#4cc2ff',
  weather: '#7bd88f',
  science: '#5eead4',
  amateur: '#f472b6',
  comms: '#c4b5fd',
  starlink: '#8b5cf6',
  misc: '#f87171',
  other: '#94a3b8',
  debris: '#78716c',
};

/**
 * Short label of the group an object is shown under (its primary group),
 * for lists and tooltips next to the category color.
 */
export function recordGroupLabel(record: SatelliteRecord): string {
  if (record.primaryGroup) return leafLabel(record.primaryGroup);
  return leafLabel(record.groups.length > 0 ? UNLISTED_LEAF : ADDED_LEAF);
}
