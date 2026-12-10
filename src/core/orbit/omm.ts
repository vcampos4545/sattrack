/**
 * CelesTrak OMM (`FORMAT=csv`) parser.
 *
 * Why CSV instead of `FORMAT=tle`: the five-digit NORAD catalog numbers ran
 * out in July 2026, and CelesTrak does not publish TLEs for objects with
 * six-digit numbers. Every launch since then is missing from `FORMAT=tle`
 * downloads but present in the OMM formats. CSV is the most compact of those.
 *
 * Each OMM row is converted to standard TLE lines (Alpha-5 for catalog
 * numbers 100000-339999) and then validated by the same `parseTlePair` as
 * downloaded TLEs, so everything downstream (SGP4 via `twoline2satrec`, the
 * TLE panel, the propagation workers) keeps one element-set representation.
 * The TLE fields carry the precision of CelesTrak's own TLEs: the epoch is
 * rounded to 1e-8 day (under 1 ms) and the eccentricity to 7 digits (the CSV
 * has 8), so a few last digits can differ from CelesTrak's `FORMAT=tle` text.
 * Positions agree with `json2satrec` on the same OMM to well under 0.1 km a
 * few hours from epoch.
 */
import type { TleRecord } from '../../types/satellite';
import { parseTlePair, tleChecksum, type TleParseError } from './tle-parser';

/** One OMM record as CelesTrak writes it in CSV. Numbers stay as text until converted. */
export interface OmmFields {
  OBJECT_NAME: string;
  OBJECT_ID: string;
  EPOCH: string;
  MEAN_MOTION: string;
  ECCENTRICITY: string;
  INCLINATION: string;
  RA_OF_ASC_NODE: string;
  ARG_OF_PERICENTER: string;
  MEAN_ANOMALY: string;
  EPHEMERIS_TYPE: string;
  CLASSIFICATION_TYPE: string;
  NORAD_CAT_ID: string;
  ELEMENT_SET_NO: string;
  REV_AT_EPOCH: string;
  BSTAR: string;
  MEAN_MOTION_DOT: string;
  MEAN_MOTION_DDOT: string;
}

const REQUIRED: readonly (keyof OmmFields)[] = [
  'OBJECT_NAME',
  'EPOCH',
  'MEAN_MOTION',
  'ECCENTRICITY',
  'INCLINATION',
  'RA_OF_ASC_NODE',
  'ARG_OF_PERICENTER',
  'MEAN_ANOMALY',
  'NORAD_CAT_ID',
  'BSTAR',
  'MEAN_MOTION_DOT',
  'MEAN_MOTION_DDOT',
];

/** Letters of the Alpha-5 scheme: A = 10 ... Z = 33, skipping I and O. */
const ALPHA5_LETTERS = 'ABCDEFGHJKLMNPQRSTUVWXYZ';

/** Encodes a catalog number for the five-character TLE field (Alpha-5 above 99999). */
export function numberToAlpha5(n: number): string {
  if (!Number.isInteger(n) || n <= 0 || n > 339_999) throw new Error(`Catalog number ${n} does not fit a TLE`);
  if (n < 100_000) return String(n).padStart(5, '0');
  return `${ALPHA5_LETTERS[Math.floor(n / 10_000) - 10]}${String(n % 10_000).padStart(4, '0')}`;
}

/**
 * TLE "assumed decimal point" exponent field, 8 characters: sign or space,
 * five mantissa digits, exponent sign, one exponent digit. 0.10360611e-3 is
 * written ` 10361-3`. Values too small for the field are written as zero.
 */
export function formatExponentField(value: number): string {
  if (!Number.isFinite(value)) throw new Error(`Not a number: ${value}`);
  const sign = value < 0 ? '-' : ' ';
  const abs = Math.abs(value);
  if (abs === 0) return ' 00000+0';
  let exp = Math.floor(Math.log10(abs)) + 1;
  let mantissa = Math.round((abs / 10 ** exp) * 1e5);
  if (mantissa >= 100_000) {
    mantissa = 10_000;
    exp++;
  }
  if (exp < -9) return ' 00000+0';
  if (exp > 9) throw new Error(`Value ${value} is too large for a TLE field`);
  return `${sign}${String(mantissa).padStart(5, '0')}${exp < 0 ? '-' : '+'}${Math.abs(exp)}`;
}

/** First derivative of mean motion, 10 characters: ` .00001234` or `-.00001234`. */
function formatNdot(value: number): string {
  const abs = Math.abs(value);
  const digits = Math.round(abs * 1e8);
  if (digits >= 1e8) throw new Error(`MEAN_MOTION_DOT ${value} is too large for a TLE`);
  return `${value < 0 ? '-' : ' '}.${String(digits).padStart(8, '0')}`;
}

const fixed = (value: number, width: number, decimals: number) => value.toFixed(decimals).padStart(width, ' ');

/** `1998-067A` -> `98067A`, padded to the 8-character TLE field. */
function formatIntlDesignator(objectId: string): string {
  const m = /^(\d{2})(\d{2})-(\d{3})([A-Z]{1,3})$/.exec(objectId.trim());
  return (m ? `${m[2]}${m[3]}${m[4]}` : '').padEnd(8, ' ');
}

/** Year and day-of-year (1-based, fractional) of an OMM epoch, rounded to the TLE's 1e-8 day. */
function epochYearDay(epoch: string): { year: number; day: number } {
  const iso = /Z$/i.test(epoch) ? epoch : `${epoch}Z`;
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) throw new Error(`Invalid EPOCH "${epoch}"`);
  // Date keeps milliseconds; CelesTrak writes microseconds.
  const fraction = /\.(\d+)Z$/i.exec(iso)?.[1] ?? '';
  const beyondMs = fraction.length > 3 ? Number(`0.${fraction.slice(3)}`) : 0;
  let year = new Date(ms).getUTCFullYear();
  let day = Math.round(((ms + beyondMs - Date.UTC(year, 0, 1)) / 86_400_000 + 1) * 1e8) / 1e8;
  const daysInYear = (Date.UTC(year + 1, 0, 1) - Date.UTC(year, 0, 1)) / 86_400_000;
  if (day >= daysInYear + 1) {
    year++;
    day -= daysInYear;
  }
  return { year, day };
}

const num = (fields: OmmFields, key: keyof OmmFields): number => {
  const v = Number(fields[key]);
  if (fields[key].trim() === '' || !Number.isFinite(v)) throw new Error(`${key} is not a number: "${fields[key]}"`);
  return v;
};

/** Writes an OMM record as TLE line 1 and line 2 (69 characters each, with checksums). */
export function ommToTleLines(fields: OmmFields): { line1: string; line2: string } {
  const noradId = num(fields, 'NORAD_CAT_ID');
  const satnum = numberToAlpha5(noradId);
  const classification = (fields.CLASSIFICATION_TYPE || 'U').trim().charAt(0) || 'U';
  const { year, day } = epochYearDay(fields.EPOCH);
  const epochField = `${String(year % 100).padStart(2, '0')}${day.toFixed(8).padStart(12, '0')}`;
  const ephemerisType = (fields.EPHEMERIS_TYPE ?? '').trim().charAt(0) || '0';
  const elsetNo = Math.trunc(Number(fields.ELEMENT_SET_NO) || 0) % 10_000;
  const revs = Math.trunc(Number(fields.REV_AT_EPOCH) || 0) % 100_000;
  const ecc = Math.round(num(fields, 'ECCENTRICITY') * 1e7);
  if (ecc < 0 || ecc >= 1e7) throw new Error(`ECCENTRICITY out of range: ${fields.ECCENTRICITY}`);
  const meanMotion = num(fields, 'MEAN_MOTION');
  if (meanMotion <= 0 || meanMotion >= 100) throw new Error(`MEAN_MOTION out of range: ${fields.MEAN_MOTION}`);

  const body1 =
    `1 ${satnum}${classification} ${formatIntlDesignator(fields.OBJECT_ID ?? '')} ${epochField} ` +
    `${formatNdot(num(fields, 'MEAN_MOTION_DOT'))} ${formatExponentField(num(fields, 'MEAN_MOTION_DDOT'))} ` +
    `${formatExponentField(num(fields, 'BSTAR'))} ${ephemerisType} ${String(elsetNo).padStart(4, ' ')}`;
  const body2 =
    `2 ${satnum} ${fixed(num(fields, 'INCLINATION'), 8, 4)} ${fixed(num(fields, 'RA_OF_ASC_NODE'), 8, 4)} ` +
    `${String(ecc).padStart(7, '0')} ${fixed(num(fields, 'ARG_OF_PERICENTER'), 8, 4)} ` +
    `${fixed(num(fields, 'MEAN_ANOMALY'), 8, 4)} ${fixed(meanMotion, 11, 8)}${String(revs).padStart(5, ' ')}`;
  if (body1.length !== 68 || body2.length !== 68) {
    throw new Error(`Could not write TLE lines (lengths ${body1.length + 1}, ${body2.length + 1})`);
  }
  return { line1: `${body1}${tleChecksum(body1)}`, line2: `${body2}${tleChecksum(body2)}` };
}

/** Splits one CSV line. Handles double-quoted fields with `""` escapes. */
export function splitCsvLine(line: string): string[] {
  if (!line.includes('"')) return line.split(',');
  const out: string[] = [];
  let cur = '';
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i]!;
    if (quoted) {
      if (c === '"' && line[i + 1] === '"') {
        cur += '"';
        i++;
      } else if (c === '"') quoted = false;
      else cur += c;
    } else if (c === '"') quoted = true;
    else if (c === ',') {
      out.push(cur);
      cur = '';
    } else cur += c;
  }
  out.push(cur);
  return out;
}

export interface OmmCsvParseResult {
  records: TleRecord[];
  errors: TleParseError[];
}

/**
 * Parses CelesTrak OMM CSV text into validated element sets. Columns are found
 * by header name, so column order does not matter. Rows that cannot be
 * converted or fail TLE validation are reported in `errors` and skipped.
 *
 * `memo` (optional) maps a raw data row to its parsed record. Groups overlap
 * heavily (most objects appear in "active" and in one or more named groups),
 * so sharing it across downloads parses each distinct row once and hands out
 * the same `TleRecord` object for it.
 */
export interface OmmRowMemo {
  get(row: string): TleRecord | Error | undefined;
  set(row: string, parsed: TleRecord | Error): unknown;
}

export function parseOmmCsv(text: string, memo?: OmmRowMemo): OmmCsvParseResult {
  const lines = text.split(/\r?\n/);
  const records: TleRecord[] = [];
  const errors: TleParseError[] = [];
  let header: string[] | null = null;
  let index: Record<string, number> = {};
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (line.trim() === '') continue;
    if (!header) {
      header = splitCsvLine(line).map((h) => h.trim().toUpperCase());
      index = Object.fromEntries(header.map((h, j) => [h, j]));
      const missing = REQUIRED.filter((k) => index[k] === undefined);
      if (missing.length) {
        errors.push({ line: i + 1, message: `CSV header is missing ${missing.join(', ')}` });
        return { records, errors };
      }
      continue;
    }
    let parsed = memo?.get(line);
    if (!parsed) {
      try {
        const cells = splitCsvLine(line);
        const fields = {} as OmmFields;
        for (const key of Object.keys(index) as (keyof OmmFields)[]) fields[key] = (cells[index[key]!] ?? '').trim();
        const { line1, line2 } = ommToTleLines(fields);
        parsed = parseTlePair(fields.OBJECT_NAME, line1, line2);
      } catch (err) {
        parsed = err as Error;
      }
      memo?.set(line, parsed);
    }
    if (parsed instanceof Error) {
      const name = (splitCsvLine(line)[index.OBJECT_NAME!] ?? '').trim();
      errors.push({ line: i + 1, message: `${name ? `${name}: ` : ''}${parsed.message}` });
    } else records.push(parsed);
  }
  if (!header) errors.push({ line: 1, message: 'Empty CSV' });
  return { records, errors };
}
