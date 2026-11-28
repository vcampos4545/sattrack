/**
 * Layout math of the Tracked-list pass timeline: window, time to x, block
 * geometry, local hour ticks, and grouping passes into one row per satellite.
 * Local-time cases set TZ and re-import the module, like time/time-zones.
 */
import { afterAll, describe, expect, it, vi } from 'vitest';
import type { PassSearchResult } from '../../core/orbit/pass-prediction';
import {
  blockGeometry,
  elevationBand,
  MIN_BLOCK_PX,
  tickStepHours,
  timelineRows,
  timeToX,
} from '../../components/passes/timeline-layout';
import type { Pass } from '../../types/passes';

const H = 3_600_000;
const T0 = Date.parse('2026-11-24T00:00:00Z');

afterAll(() => {
  vi.unstubAllEnvs();
});

async function layoutIn(tz: string) {
  vi.stubEnv('TZ', tz);
  vi.resetModules();
  return import('../../components/passes/timeline-layout');
}

function pass(noradId: number, aosMs: number, losMs = aosMs + 10 * 60_000, maxEl = 45): Pass {
  return {
    id: `${noradId}-${aosMs}`,
    noradId,
    elevationMaskDeg: 10,
    aosMs,
    aosAzimuthDeg: 0,
    losMs,
    losAzimuthDeg: 180,
    maxElevationMs: (aosMs + losMs) / 2,
    maxElevationDeg: maxEl,
    maxElevationAzimuthDeg: 90,
    durationS: (losMs - aosMs) / 1000,
    inProgressAtSearchStart: false,
    track: [],
  };
}

function result(
  noradId: number,
  passes: Pass[],
  status: PassSearchResult['status'] = 'ok',
  scannedUntilMs = T0 + 24 * H,
): PassSearchResult {
  return {
    noradId,
    status,
    passes,
    elevationMaskDeg: 10,
    searchStartMs: T0,
    windowEndMs: T0 + 24 * H,
    scannedUntilMs,
    highestSampledElevationDeg: 0,
  } as PassSearchResult;
}

describe('time to x', () => {
  const win = { startMs: T0, endMs: T0 + 10 * H };

  it('maps the window linearly onto the track', () => {
    expect(timeToX(T0, win, 1000)).toBe(0);
    expect(timeToX(T0 + 10 * H, win, 1000)).toBe(1000);
    expect(timeToX(T0 + 2.5 * H, win, 1000)).toBe(250);
    // Not clamped: callers clip.
    expect(timeToX(T0 - H, win, 1000)).toBe(-100);
  });

  it('returns 0 for an empty window', () => {
    expect(timeToX(T0 + H, { startMs: T0, endMs: T0 }, 1000)).toBe(0);
  });
});

describe('block geometry', () => {
  const win = { startMs: T0, endMs: T0 + 10 * H };

  it('spans AOS to LOS', () => {
    // Meteor-style example: passes at 2 h and 6 h, 10 minutes each, on a 1000 px track.
    const a = blockGeometry(T0 + 2 * H, T0 + 2 * H + 10 * 60_000, win, 1000)!;
    const b = blockGeometry(T0 + 6 * H, T0 + 6 * H + 10 * 60_000, win, 1000)!;
    expect(a.x).toBeCloseTo(200);
    expect(a.width).toBeCloseTo(1000 / 60);
    expect(b.x).toBeCloseTo(600);
    expect(b.width).toBeCloseTo(a.width);
  });

  it('clips passes that cross the window edges and drops those outside', () => {
    expect(blockGeometry(T0 - H, T0 + H, win, 1000)).toEqual({ x: 0, width: 100 });
    const end = blockGeometry(T0 + 9.5 * H, T0 + 11 * H, win, 1000)!;
    expect(end.x).toBeCloseTo(950);
    expect(end.width).toBeCloseTo(50);
    expect(blockGeometry(T0 - 2 * H, T0 - H, win, 1000)).toBeNull();
    expect(blockGeometry(T0 + 10 * H, T0 + 11 * H, win, 1000)).toBeNull();
  });

  it('widens very short passes to the minimum width around their center', () => {
    const g = blockGeometry(T0 + 5 * H, T0 + 5 * H + 1000, win, 1000)!;
    expect(g.width).toBe(MIN_BLOCK_PX);
    expect(g.x + g.width / 2).toBeCloseTo(500, 1);
  });
});

describe('window and hour ticks in local time', () => {
  it('starts one local hour before the current hour and covers the search window', async () => {
    const { timelineWindow } = await layoutIn('UTC');
    const now = Date.parse('2026-11-24T14:37:00Z');
    const win = timelineWindow(now, 3);
    expect(win.startMs).toBe(Date.parse('2026-11-24T13:00:00Z'));
    expect(win.endMs).toBe(now + 3 * 24 * H);
  });

  it('aligns to local hours in a half-hour zone', async () => {
    const { timelineWindow, hourTicks } = await layoutIn('Asia/Kolkata'); // UTC+5:30
    const now = Date.parse('2026-11-24T14:37:00Z'); // 20:07 local
    const win = timelineWindow(now, 1);
    expect(win.startMs).toBe(Date.parse('2026-11-24T13:30:00Z')); // 19:00 local
    const ticks = hourTicks(win, 6);
    expect(ticks.map((t) => t.hour)).toEqual([0, 6, 12, 18]);
    expect(ticks[0]).toMatchObject({ ms: Date.parse('2026-11-24T18:30:00Z'), dayStart: true });
  });

  it('keeps ticks on the local clock across a daylight-saving change', async () => {
    const { hourTicks } = await layoutIn('America/Denver');
    // US DST ends 2026-11-01 02:00 MDT -> 01:00 MST.
    const win = { startMs: Date.parse('2026-11-01T05:00:00Z'), endMs: Date.parse('2026-11-01T13:00:00Z') };
    const ticks = hourTicks(win, 3);
    expect(ticks.map((t) => t.hour)).toEqual([0, 3, 6]);
    // 03:00 MST is 10:00 UTC; 00:00 MDT is 06:00 UTC.
    expect(ticks.map((t) => t.ms)).toEqual([
      Date.parse('2026-11-01T06:00:00Z'),
      Date.parse('2026-11-01T10:00:00Z'),
      Date.parse('2026-11-01T13:00:00Z'),
    ]);
  });

  it('picks the smallest tick step that leaves room for labels', () => {
    const day = { startMs: T0, endMs: T0 + 24 * H };
    expect(tickStepHours(day, 24 * 60)).toBe(1); // 60 px/h
    expect(tickStepHours(day, 24 * 30)).toBe(2);
    expect(tickStepHours(day, 24 * 10)).toBe(6);
    expect(tickStepHours(day, 24)).toBe(24);
  });
});

describe('rows per tracked satellite', () => {
  it('groups merged results into one row per satellite in Tracked-list order', () => {
    const meteor = [pass(57166, T0 + 18 * H), pass(57166, T0 + 14 * H)];
    const iss = [pass(25544, T0 + 3 * H)];
    const results = new Map([
      [25544, result(25544, iss)],
      [57166, result(57166, meteor)],
    ]);
    const [meteorRow, issRow] = timelineRows([57166, 25544], results, new Map());
    expect([meteorRow!.noradId, issRow!.noradId]).toEqual([57166, 25544]);
    // Two blocks for the satellite with two passes, sorted by AOS.
    expect(meteorRow!.passes.map((p) => p.aosMs)).toEqual([T0 + 14 * H, T0 + 18 * H]);
    expect(issRow!.passes).toHaveLength(1);
    expect(meteorRow!.status).toBe('ok');
    expect(meteorRow!.searchedUntilMs).toBe(T0 + 24 * H);
  });

  it('keeps satellites with no pass as empty rows with a reason', () => {
    const results = new Map([
      [1, result(1, [])],
      [2, result(2, [], 'never-above-mask')],
      [3, result(3, [], 'always-above-mask')],
      [4, result(4, [], 'propagation-error')],
    ]);
    const rows = timelineRows([1, 2, 3, 4, 5, 6], results, new Map([[6, 'worker crashed']]));
    expect(rows.map((r) => [r.noradId, r.status, r.passes.length])).toEqual([
      [1, 'ok', 0],
      [2, 'never-above-mask', 0],
      [3, 'always-above-mask', 0],
      [4, 'failed', 0],
      [5, 'pending', 0],
      [6, 'failed', 0],
    ]);
  });

  it('shades by max elevation like the passes table', () => {
    expect(elevationBand(10)).toBe('low');
    expect(elevationBand(30)).toBe('mid');
    expect(elevationBand(59.9)).toBe('mid');
    expect(elevationBand(60)).toBe('high');
  });
});
