/**
 * Layout math for the Tracked-list pass timeline (`PassTimeline.tsx`): the
 * time window, time-to-x mapping, local hour ticks, and one row of pass
 * blocks per tracked satellite. Pure and framework-free so it can be unit
 * tested. Times are UTC ms; ticks fall on local clock hours.
 */
import type { PassSearchResult } from '../../core/orbit/pass-prediction';
import type { Pass } from '../../types/passes';

const HOUR_MS = 3_600_000;

/** Visible time window of the timeline, UTC ms. */
export interface TimelineWindow {
  startMs: number;
  endMs: number;
}

/** Start of the local clock hour containing `ms`. */
export function floorLocalHour(ms: number): number {
  const d = new Date(ms);
  d.setMinutes(0, 0, 0);
  return d.getTime();
}

/**
 * Window from one local hour before the current hour to the end of the pass
 * search (`searchDays` after now), so "now" sits near the left edge and every
 * predicted pass fits. It moves in whole hours as the clock advances.
 */
export function timelineWindow(nowMs: number, searchDays: number): TimelineWindow {
  const startMs = floorLocalHour(nowMs) - HOUR_MS;
  const endMs = Math.max(startMs + HOUR_MS, nowMs + Math.max(0, searchDays) * 86_400_000);
  return { startMs, endMs };
}

/** X position of `ms` on a track `widthPx` wide spanning the window. Not clamped. */
export function timeToX(ms: number, win: TimelineWindow, widthPx: number): number {
  const span = win.endMs - win.startMs;
  if (span <= 0) return 0;
  return ((ms - win.startMs) / span) * widthPx;
}

/** Narrowest block drawn, so a short pass stays visible and clickable. */
export const MIN_BLOCK_PX = 3;

export interface BlockGeometry {
  /** Left edge, px from the track start. */
  x: number;
  width: number;
}

/**
 * Horizontal extent of the interval [aosMs, losMs], clipped to the window.
 * Null when it lies entirely outside. Widened to `MIN_BLOCK_PX` around its
 * center when shorter than that.
 */
export function blockGeometry(aosMs: number, losMs: number, win: TimelineWindow, widthPx: number): BlockGeometry | null {
  if (losMs <= win.startMs || aosMs >= win.endMs || losMs < aosMs) return null;
  const left = timeToX(Math.max(aosMs, win.startMs), win, widthPx);
  const right = timeToX(Math.min(losMs, win.endMs), win, widthPx);
  const width = right - left;
  if (width >= MIN_BLOCK_PX) return { x: left, width };
  const center = (left + right) / 2;
  return { x: center - MIN_BLOCK_PX / 2, width: MIN_BLOCK_PX };
}

/** Tick steps in hours; the first one that leaves room for a label is used. */
const TICK_STEPS_H = [1, 2, 3, 6, 12, 24];

/** Hours between ticks so that ticks are at least `minGapPx` apart. */
export function tickStepHours(win: TimelineWindow, widthPx: number, minGapPx = 44): number {
  const hours = (win.endMs - win.startMs) / HOUR_MS;
  const pxPerHour = hours > 0 ? widthPx / hours : 0;
  return TICK_STEPS_H.find((h) => h * pxPerHour >= minGapPx) ?? 24;
}

export interface TimelineTick {
  ms: number;
  /** Local clock hour, 0 to 23. */
  hour: number;
  /** True at local midnight, where the axis shows the date. */
  dayStart: boolean;
}

/**
 * Ticks at local clock hours that are a multiple of `stepHours`, inside the
 * window. Walks hour by hour from the first whole hour, so a daylight-saving
 * change keeps ticks on the local clock.
 */
export function hourTicks(win: TimelineWindow, stepHours: number): TimelineTick[] {
  const ticks: TimelineTick[] = [];
  let t = floorLocalHour(win.startMs);
  if (t < win.startMs) t += HOUR_MS;
  for (; t <= win.endMs; t += HOUR_MS) {
    // Re-floor: under a 30-minute zone shift, adding an hour can land off the hour.
    const ms = floorLocalHour(t);
    if (ms < win.startMs) continue;
    const hour = new Date(ms).getHours();
    if (hour % stepHours === 0 && ticks.at(-1)?.ms !== ms) ticks.push({ ms, hour, dayStart: hour === 0 });
  }
  return ticks;
}

/** What a row shows when it has no pass blocks. */
export type TimelineRowStatus = 'ok' | 'pending' | 'never-above-mask' | 'always-above-mask' | 'failed';

export interface TimelineRow {
  noradId: number;
  status: TimelineRowStatus;
  /** This satellite's passes, sorted by AOS. Empty unless `status` is `ok`. */
  passes: Pass[];
  /**
   * The search covered times before this, UTC ms. After it, an empty row
   * means "not searched", not "no pass". Null when there is no result.
   */
  searchedUntilMs: number | null;
}

/**
 * One row per tracked satellite, in Tracked-list order, from the per-satellite
 * results the pass scheduler already computed (`usePassStore().results`).
 * Satellites without a result yet are `pending`; failed searches and
 * propagation errors are `failed`. Pure.
 */
export function timelineRows(
  trackedIds: readonly number[],
  results: ReadonlyMap<number, PassSearchResult>,
  failures: ReadonlyMap<number, string>,
): TimelineRow[] {
  return trackedIds.map((noradId) => {
    const r = results.get(noradId);
    if (!r) return { noradId, status: failures.has(noradId) ? 'failed' : 'pending', passes: [], searchedUntilMs: null };
    if (r.status === 'propagation-error') return { noradId, status: 'failed', passes: [], searchedUntilMs: null };
    const status: TimelineRowStatus =
      r.status === 'never-above-mask' ? 'never-above-mask' : r.status === 'always-above-mask' ? 'always-above-mask' : 'ok';
    const passes = r.passes.filter((p) => p.noradId === noradId).sort((a, b) => a.aosMs - b.aosMs);
    return { noradId, status, passes, searchedUntilMs: r.scannedUntilMs };
  });
}

/** Shading band of a pass by its maximum elevation, matching the passes table. */
export function elevationBand(maxElevationDeg: number): 'high' | 'mid' | 'low' {
  if (maxElevationDeg >= 60) return 'high';
  if (maxElevationDeg >= 30) return 'mid';
  return 'low';
}
