import { describe, expect, it } from 'vitest';
import { formatExponentField, numberToAlpha5, ommToTleLines, parseOmmCsv, splitCsvLine, type OmmFields } from '../../core/orbit/omm';
import { createSatrec, propagateToTime } from '../../core/orbit/sgp4';
import { parseTlePair } from '../../core/orbit/tle-parser';
import { OMM_CSV_HEADER } from '../fixtures/omm-csv';

// CelesTrak's CSV row and TLE for the same ISS element set.
const ISS_ROW = 'ISS (ZARYA),1998-067A,2019-06-05T12:12:58.000032,15.51174618,.0008217,51.6433,59.2583,16.4489,347.6017,0,U,25544,999,17344,.59442E-4,.3075E-4,0';
const ISS_L1 = '1 25544U 98067A   19156.50900463  .00003075  00000+0  59442-4 0  9991';
const ISS_L2 = '2 25544  51.6433  59.2583 0008217  16.4489 347.6017 15.51174618173442';

const fields = (row: string): OmmFields => {
  const keys = OMM_CSV_HEADER.split(',');
  const cells = row.split(',');
  return Object.fromEntries(keys.map((k, i) => [k, cells[i] ?? ''])) as unknown as OmmFields;
};

describe('numberToAlpha5', () => {
  it('writes five-digit numbers as-is and larger ones in Alpha-5', () => {
    expect(numberToAlpha5(5)).toBe('00005');
    expect(numberToAlpha5(99999)).toBe('99999');
    expect(numberToAlpha5(100000)).toBe('A0000');
    expect(numberToAlpha5(101330)).toBe('A1330');
    expect(numberToAlpha5(180000)).toBe('J0000'); // I is skipped
    expect(numberToAlpha5(230000)).toBe('P0000'); // O is skipped
    expect(numberToAlpha5(339999)).toBe('Z9999');
    expect(() => numberToAlpha5(340000)).toThrow(/does not fit/);
  });
});

describe('formatExponentField', () => {
  it('writes TLE assumed-decimal exponent fields', () => {
    expect(formatExponentField(0)).toBe(' 00000+0');
    expect(formatExponentField(0.59442e-4)).toBe(' 59442-4');
    expect(formatExponentField(-0.11606e-4)).toBe('-11606-4');
    expect(formatExponentField(0.10360611e-3)).toBe(' 10361-3');
    expect(formatExponentField(0.999996e-3)).toBe(' 10000-2'); // rounding carries into the exponent
    expect(formatExponentField(1e-12)).toBe(' 00000+0');
  });
});

describe('splitCsvLine', () => {
  it('splits plain and quoted fields', () => {
    expect(splitCsvLine('a,b,,c')).toEqual(['a', 'b', '', 'c']);
    expect(splitCsvLine('"FOO, BAR",x,"say ""hi"""')).toEqual(['FOO, BAR', 'x', 'say "hi"']);
  });
});

describe('ommToTleLines', () => {
  it('reproduces CelesTrak\'s TLE for the same element set', () => {
    expect(ommToTleLines(fields(ISS_ROW))).toEqual({ line1: ISS_L1, line2: ISS_L2 });
  });

  it('writes six-digit catalog numbers in Alpha-5 and parses back to the same number', () => {
    const row = 'TANLUOZHE-1 OBJECT A,2026-254A,2026-12-10T06:17:01.713696,14.90775612,.00133047,97.7916,169.1616,168.7170,191.4349,0,U,101330,999,429,.10360611E-3,.964E-5,0';
    const { line1, line2 } = ommToTleLines(fields(row));
    expect(line1).toBe('1 A1330U 26254A   26344.26182539  .00000964  00000+0  10361-3 0  9993');
    expect(line2.slice(0, 8)).toBe('2 A1330 ');
    const tle = parseTlePair('TANLUOZHE-1 OBJECT A', line1, line2);
    expect(tle.noradId).toBe(101330);
    expect(tle.eccentricity).toBeCloseTo(0.0013305, 7);
  });

  it('propagates like the OMM itself', () => {
    const { line1, line2 } = ommToTleLines(fields(ISS_ROW));
    const tle = parseTlePair('ISS', line1, line2);
    const ref = parseTlePair('ISS', ISS_L1, ISS_L2);
    const t = ref.epochMs + 6 * 3_600_000;
    const a = propagateToTime(createSatrec(tle), t);
    const b = propagateToTime(createSatrec(ref), t);
    if (!a.ok || !b.ok) throw new Error('propagation failed');
    expect(a.state.positionKm.x).toBeCloseTo(b.state.positionKm.x, 6);
  });

  it('rejects values a TLE cannot hold', () => {
    expect(() => ommToTleLines(fields(ISS_ROW.replace(',.0008217,', ',1.2,')))).toThrow(/ECCENTRICITY/);
    expect(() => ommToTleLines(fields(ISS_ROW.replace('2019-06-05T12:12:58.000032', 'soon')))).toThrow(/EPOCH/);
    expect(() => ommToTleLines(fields(ISS_ROW.replace(',25544,', ',400000,')))).toThrow(/does not fit/);
  });

  it('rolls an epoch that rounds up to the next year over', () => {
    const row = ISS_ROW.replace('2019-06-05T12:12:58.000032', '2019-12-31T23:59:59.9999999');
    expect(ommToTleLines(fields(row)).line1.slice(18, 32)).toBe('20001.00000000');
  });
});

describe('parseOmmCsv', () => {
  it('parses by header name, reports bad rows, and memoizes rows', () => {
    const reordered = 'NORAD_CAT_ID,OBJECT_NAME,' + OMM_CSV_HEADER.replace('OBJECT_NAME,', '').replace(',NORAD_CAT_ID', '');
    const cells = ISS_ROW.split(',');
    const row = [cells[11], cells[0], ...cells.slice(1, 11), ...cells.slice(12)].join(',');
    const memo = new Map();
    const text = `${reordered}\n${row}\n7,BROKEN,2020-001A,x,1,0,0,0,0,0,0,U,1,1,0,0,0\n`;
    const a = parseOmmCsv(text, memo);
    expect(a.records.map((r) => [r.noradId, r.name, r.line1])).toEqual([[25544, 'ISS (ZARYA)', ISS_L1]]);
    expect(a.errors).toHaveLength(1);
    expect(a.errors[0]!.message).toMatch(/^BROKEN: Invalid EPOCH/);
    const b = parseOmmCsv(text, memo);
    expect(b.records[0]).toBe(a.records[0]);
  });

  it('reports a missing header column instead of guessing', () => {
    const r = parseOmmCsv('OBJECT_NAME,EPOCH\nX,2020-01-01T00:00:00\n');
    expect(r.records).toEqual([]);
    expect(r.errors[0]!.message).toMatch(/missing MEAN_MOTION/);
  });
});
