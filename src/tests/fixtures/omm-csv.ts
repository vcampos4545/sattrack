/**
 * Test helper: writes TLE fixtures as CelesTrak OMM CSV (`FORMAT=csv`), the
 * format the catalog downloads, so tests can keep readable TLE fixtures.
 */
import { parseExponentField, parseTleText } from '../../core/orbit/tle-parser';

export const OMM_CSV_HEADER =
  'OBJECT_NAME,OBJECT_ID,EPOCH,MEAN_MOTION,ECCENTRICITY,INCLINATION,RA_OF_ASC_NODE,ARG_OF_PERICENTER,MEAN_ANOMALY,EPHEMERIS_TYPE,CLASSIFICATION_TYPE,NORAD_CAT_ID,ELEMENT_SET_NO,REV_AT_EPOCH,BSTAR,MEAN_MOTION_DOT,MEAN_MOTION_DDOT';

/** `98067A` -> `1998-067A`. */
function objectId(intl: string): string {
  const m = /^(\d{2})(\d{3})([A-Z]+)$/.exec(intl);
  if (!m) return '';
  const yy = Number(m[1]);
  return `${yy < 57 ? 2000 + yy : 1900 + yy}-${m[2]}${m[3]}`;
}

/** TLE epoch fields -> ISO timestamp with microseconds, no zone (as CelesTrak writes it). */
function epochIso(line1: string): string {
  const yy = Number(line1.slice(18, 20));
  const year = yy < 57 ? 2000 + yy : 1900 + yy;
  const day = Number(line1.slice(20, 32));
  const totalUs = Math.round((day - 1) * 86_400e6);
  const ms = Date.UTC(year, 0, 1) + Math.floor(totalUs / 1000);
  const us = totalUs % 1000;
  return `${new Date(ms).toISOString().slice(0, 23)}${String(us).padStart(3, '0')}`;
}

/** One CSV row per TLE in `tleText` (no header). */
export function tleToCsvRows(tleText: string): string[] {
  return parseTleText(tleText).records.map((r) =>
    [
      r.name,
      objectId(r.intlDesignator),
      epochIso(r.line1),
      r.line2.slice(52, 63).trim(),
      `.${r.line2.slice(26, 33)}`,
      r.line2.slice(8, 16).trim(),
      r.line2.slice(17, 25).trim(),
      r.line2.slice(34, 42).trim(),
      r.line2.slice(43, 51).trim(),
      r.line1[62],
      r.line1[7],
      r.noradId,
      r.line1.slice(64, 68).trim(),
      r.line2.slice(63, 68).trim(),
      parseExponentField(r.line1.slice(53, 61)),
      Number(r.line1.slice(33, 43)),
      parseExponentField(r.line1.slice(44, 52)),
    ].join(','),
  );
}

/** TLE text -> a complete CelesTrak OMM CSV document. Extra raw rows are appended as-is. */
export function tleToCsv(tleText: string, ...rawRows: string[]): string {
  return [OMM_CSV_HEADER, ...tleToCsvRows(tleText), ...rawRows].join('\n') + '\n';
}
