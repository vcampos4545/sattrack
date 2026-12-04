/**
 * Canvas 2D drawing for the ground-track map. Rendering only: positions come
 * from map-model.ts (core/orbit underneath), projection from mercator.ts.
 *
 * Two layers: the base map (ocean, graticule, land) is redrawn only when the
 * view or size changes; the overlay (footprints, tracks, markers) every frame.
 * Both are clipped to `mapRect`, so nothing is drawn in the margin left where
 * the fitted world is smaller than the panel.
 */
import { splitIndex, type GroundTrackPoint } from '../../core/orbit/ground-track';
import type { ObserverLocation } from '../../types/observer';
import { CATEGORY_COLORS } from '../../utils/category-colors';
import type { MapModel, MapSatellite } from './map-model';
import { mapRect, MAX_LAT_DEG, mercatorY, projector, worldCopies, type MapRect, type MapView, type Projector, type Viewport } from './mercator';

/** Same palette as the former 3D globe's land texture. */
export const MAP_STYLE = {
  ocean: '#08111f',
  land: '#16233a',
  coast: '#3a4d6c',
  grid: 'rgba(124, 138, 161, 0.14)',
  gridMajor: 'rgba(124, 138, 161, 0.32)',
  edge: 'rgba(124, 138, 161, 0.4)',
} as const;

/** Overlay colors. Mirror the design tokens in index.css. */
export const GT_COLORS = {
  past: '#8494b0',
  future: '#4cc2ff',
  footprint: '#f2b84b',
  footprintVisible: '#3ecf8e',
  observer: '#d5deeb',
  observerVisible: '#3ecf8e',
  subPoint: '#ffffff',
  label: '#d5deeb',
  halo: '#05080f',
} as const;

type Ring = [number, number][];
type Polygon = Ring[];

/** Natural Earth land in world units: a fill path, and a coastline path without the artificial edges. */
export interface LandPaths {
  fill: Path2D;
  coast: Path2D;
}

let landPending: Promise<LandPaths> | null = null;

/**
 * Natural Earth 1:110m land polygons (public domain), loaded lazily once.
 * Natural Earth splits polygons at the antimeridian and closes Antarctica
 * along the bottom of the map; those edges are filled but not stroked, so the
 * wrapping map shows no seam where they fall mid-screen.
 */
export function loadLand(): Promise<LandPaths> {
  landPending ??= import('../../assets/geo/ne-110m-land.json').then((mod) => buildLand(mod.default as Polygon[]));
  return landPending;
}

function buildLand(polygons: Polygon[]): LandPaths {
  const fill = new Path2D();
  const coast = new Path2D();
  const rad = Math.PI / 180;
  const artificial = (a: [number, number], b: [number, number]) =>
    (Math.abs(a[0]) === 180 && a[0] === b[0]) || (a[1] <= -MAX_LAT_DEG && b[1] <= -MAX_LAT_DEG);
  for (const poly of polygons) {
    for (const ring of poly) {
      ring.forEach(([lon, lat], i) => {
        const x = lon * rad;
        const y = mercatorY(lat);
        if (i === 0) fill.moveTo(x, y);
        else fill.lineTo(x, y);
      });
      fill.closePath();
      for (let i = 0; i < ring.length; i++) {
        const a = ring[i]!;
        const b = ring[(i + 1) % ring.length]!;
        if (artificial(a, b)) continue;
        coast.moveTo(a[0] * rad, mercatorY(a[1]));
        coast.lineTo(b[0] * rad, mercatorY(b[1]));
      }
    }
  }
  return { fill, coast };
}

/** Sets a transform from world units (copy k) to device pixels. Returns the scale (px per world unit). */
function setWorldTransform(ctx: CanvasRenderingContext2D, view: MapView, vp: Viewport, dpr: number, k: number): number {
  const p = projector(view, vp);
  ctx.setTransform(dpr * p.scale, 0, 0, -dpr * p.scale, dpr * p.worldX(0, k), dpr * p.worldY(0));
  return p.scale;
}

/** Clips later drawing to the map rectangle (in CSS pixels). Pair with `ctx.restore()`. */
function clipToMap(ctx: CanvasRenderingContext2D, r: MapRect, dpr: number): void {
  ctx.save();
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.beginPath();
  ctx.rect(r.left, r.top, r.right - r.left, r.bottom - r.top);
  ctx.clip();
}

export function drawBase(ctx: CanvasRenderingContext2D, view: MapView, vp: Viewport, dpr: number, land: LandPaths | null): void {
  const p = projector(view, vp);
  const r = mapRect(view, vp);
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, vp.width, vp.height);
  ctx.fillStyle = MAP_STYLE.ocean;
  ctx.fillRect(r.left, r.top, r.right - r.left, r.bottom - r.top);
  clipToMap(ctx, r, dpr);

  // Graticule every 15 degrees; equator and prime meridian slightly stronger.
  ctx.lineWidth = 1;
  for (let lon = -180; lon < 180; lon += 15) {
    ctx.strokeStyle = lon === 0 ? MAP_STYLE.gridMajor : MAP_STYLE.grid;
    const x0 = p.x(lon);
    ctx.beginPath();
    for (const x of [x0, x0 - p.worldWidth, x0 + p.worldWidth]) {
      if (x < r.left - 1 || x > r.right + 1) continue;
      const sx = Math.round(x) + 0.5;
      ctx.moveTo(sx, r.top);
      ctx.lineTo(sx, r.bottom);
    }
    ctx.stroke();
  }
  for (let lat = -75; lat <= 75; lat += 15) {
    ctx.strokeStyle = lat === 0 ? MAP_STYLE.gridMajor : MAP_STYLE.grid;
    const sy = Math.round(p.y(lat)) + 0.5;
    ctx.beginPath();
    ctx.moveTo(r.left, sy);
    ctx.lineTo(r.right, sy);
    ctx.stroke();
  }

  if (land) {
    for (const k of worldCopies(view, vp, -Math.PI, Math.PI)) {
      const s = setWorldTransform(ctx, view, vp, dpr, k);
      ctx.fillStyle = MAP_STYLE.land;
      ctx.fill(land.fill, 'evenodd');
      ctx.strokeStyle = MAP_STYLE.coast;
      ctx.lineWidth = 1 / s;
      ctx.lineJoin = 'round';
      ctx.stroke(land.coast);
    }
  }
  ctx.restore();

  // Outline the map where it does not reach the panel edge.
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  if (r.left > 0 || r.right < vp.width || r.top > 0 || r.bottom < vp.height) {
    ctx.strokeStyle = MAP_STYLE.edge;
    ctx.lineWidth = 1;
    ctx.strokeRect(Math.round(r.left) + 0.5, Math.round(r.top) + 0.5, Math.round(r.right - r.left) - 1, Math.round(r.bottom - r.top) - 1);
  }
}

/** A drawn satellite marker, for hit testing. */
export interface MarkerHit {
  noradId: number;
  x: number;
  y: number;
}

export interface OverlayInput {
  model: MapModel;
  selectedId: number | null;
  observer: ObserverLocation;
  nowMs: number;
  /** Seconds, for the pulse animation. */
  clockS: number;
  /** Show name labels next to markers (when more than one object is drawn). */
  labels: boolean;
}

/** Draws footprints, tracks and markers. Returns the marker positions drawn. */
export function drawOverlay(ctx: CanvasRenderingContext2D, view: MapView, vp: Viewport, dpr: number, input: OverlayInput): MarkerHit[] {
  const { model, selectedId, nowMs } = input;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, vp.width, vp.height);
  const p = projector(view, vp);
  const r = mapRect(view, vp);
  clipToMap(ctx, r, dpr);
  const selected = model.satellites.find((s) => s.record.noradId === selectedId && s.state) ?? null;
  const others = model.satellites.filter((s) => s !== selected && s.state);

  // Others first, so the selected object reads on top.
  for (const sat of others) drawFootprint(ctx, view, vp, dpr, sat, false);
  if (selected) drawFootprint(ctx, view, vp, dpr, selected, true);
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  for (const sat of others) {
    if (sat.track) drawTrack(ctx, p, sat.track.points, nowMs, sat.track.pastMs, sat.track.futureMs, otherTrackStyle(sat));
  }
  if (selected?.track) {
    const t = selected.track;
    drawTrack(ctx, p, t.points, nowMs, t.pastMs, t.futureMs, SELECTED_TRACK);
    drawArrows(ctx, p, t.points, nowMs, t.futureMs);
  }

  drawObserver(ctx, p, input.observer, !!selected?.observerInside);

  const hits: MarkerHit[] = [];
  for (const sat of others) hits.push(...drawMarker(ctx, p, vp, sat, false, input));
  if (selected) hits.push(...drawMarker(ctx, p, vp, selected, true, input));
  ctx.restore();
  // Markers clipped away in the margin are not clickable.
  return hits.filter((h) => h.x >= r.left && h.x <= r.right && h.y >= r.top && h.y <= r.bottom);
}

function drawFootprint(ctx: CanvasRenderingContext2D, view: MapView, vp: Viewport, dpr: number, sat: MapSatellite, selected: boolean): void {
  const ring = sat.ring;
  if (!ring) return;
  const color = selected
    ? sat.observerInside
      ? GT_COLORS.footprintVisible
      : GT_COLORS.footprint
    : CATEGORY_COLORS[sat.record.category];
  const fillAlpha = selected ? (sat.observerInside ? 0.16 : 0.09) : sat.observerInside ? 0.12 : 0.05;
  const lineAlpha = selected ? 0.95 : sat.observerInside ? 0.8 : 0.45;
  const lineWidth = selected ? 1.5 : 1;

  const path = new Path2D();
  const pts = ring.points;
  path.moveTo(pts[0]!, pts[1]!);
  for (let i = 2; i < pts.length; i += 2) path.lineTo(pts[i]!, pts[i + 1]!);
  path.closePath();

  for (const k of worldCopies(view, vp, ring.xMin, ring.xMax)) {
    const s = setWorldTransform(ctx, view, vp, dpr, k);
    ctx.globalAlpha = fillAlpha;
    ctx.fillStyle = color;
    ctx.fill(path);
    ctx.globalAlpha = lineAlpha;
    ctx.strokeStyle = color;
    ctx.lineWidth = lineWidth / s;
    ctx.stroke(path);
  }
  ctx.globalAlpha = 1;
}

interface TrackStyle {
  past: string;
  future: string;
  width: number;
  /** Opacity next to "now" and at the end of the window. */
  pastAlpha: [number, number];
  futureAlpha: [number, number];
}

const SELECTED_TRACK: TrackStyle = {
  past: GT_COLORS.past,
  future: GT_COLORS.future,
  width: 2,
  pastAlpha: [0.85, 0.08],
  futureAlpha: [1, 0.2],
};

function otherTrackStyle(sat: MapSatellite): TrackStyle {
  const c = CATEGORY_COLORS[sat.record.category];
  return { past: c, future: c, width: 1.25, pastAlpha: [0.35, 0.04], futureAlpha: [0.7, 0.1] };
}

/** Samples per stroke: the fade changes color per chunk, not per sample. */
const CHUNK = 6;

function interpolate(a: GroundTrackPoint, b: GroundTrackPoint, t: number): GroundTrackPoint {
  const f = b.timeMs === a.timeMs ? 0 : (t - a.timeMs) / (b.timeMs - a.timeMs);
  let dLon = b.longitudeDeg - a.longitudeDeg;
  if (dLon > 180) dLon -= 360;
  else if (dLon < -180) dLon += 360;
  return {
    timeMs: t,
    latitudeDeg: a.latitudeDeg + (b.latitudeDeg - a.latitudeDeg) * f,
    longitudeDeg: a.longitudeDeg + dLon * f,
    altitudeKm: a.altitudeKm + (b.altitudeKm - a.altitudeKm) * f,
  };
}

/**
 * Past (up to now) and predicted (from now) track, fading away from now.
 * The split is interpolated at the current time so it meets the marker.
 */
function drawTrack(
  ctx: CanvasRenderingContext2D,
  p: Projector,
  points: readonly GroundTrackPoint[],
  nowMs: number,
  pastMs: number,
  futureMs: number,
  style: TrackStyle,
): void {
  if (points.length < 2) return;
  const split = splitIndex(points, nowMs);
  const first = splitIndex(points, nowMs - pastMs);
  const end = splitIndex(points, nowMs + futureMs);
  const nowPt = split > 0 && split < points.length ? interpolate(points[split - 1]!, points[split]!, nowMs) : null;

  const past = points.slice(first, split);
  if (nowPt) past.push(nowPt);
  const future = points.slice(split, end);
  if (nowPt) future.unshift(nowPt);

  ctx.lineWidth = style.width;
  strokeFading(ctx, p, past, (t) => Math.min(1, (nowMs - t) / Math.max(1, pastMs)), style.past, style.pastAlpha);
  strokeFading(ctx, p, future, (t) => Math.min(1, (t - nowMs) / Math.max(1, futureMs)), style.future, style.futureAlpha);
  ctx.globalAlpha = 1;
}

function strokeFading(
  ctx: CanvasRenderingContext2D,
  p: Projector,
  pts: readonly GroundTrackPoint[],
  fadeAt: (timeMs: number) => number,
  color: string,
  [a0, a1]: [number, number],
): void {
  if (pts.length < 2) return;
  ctx.strokeStyle = color;
  const half = p.worldWidth / 2;
  for (let i = 0; i < pts.length - 1; i += CHUNK) {
    const last = Math.min(pts.length - 1, i + CHUNK);
    const f = fadeAt(pts[(i + last) >> 1]!.timeMs);
    ctx.globalAlpha = a0 + (a1 - a0) * f;
    ctx.beginPath();
    let px = p.x(pts[i]!.longitudeDeg);
    let py = p.y(pts[i]!.latitudeDeg);
    ctx.moveTo(px, py);
    for (let j = i + 1; j <= last; j++) {
      const x = p.x(pts[j]!.longitudeDeg);
      const y = p.y(pts[j]!.latitudeDeg);
      const dx = x - px;
      if (Math.abs(dx) > half) {
        // Crossed the wrap seam (off-screen or at the edge): draw on both sides.
        const shift = dx > 0 ? -p.worldWidth : p.worldWidth;
        ctx.lineTo(x + shift, y);
        ctx.moveTo(px - shift, py);
      }
      ctx.lineTo(x, y);
      px = x;
      py = y;
    }
    ctx.stroke();
  }
}

/** One direction arrow every this many samples (~12 per revolution at the default spacing). */
const ARROW_EVERY = 20;

/** Small chevrons on the predicted part of the selected track, pointing along the direction of travel. */
function drawArrows(ctx: CanvasRenderingContext2D, p: Projector, points: readonly GroundTrackPoint[], nowMs: number, futureMs: number): void {
  ctx.fillStyle = GT_COLORS.future;
  ctx.globalAlpha = 0.9;
  const half = p.worldWidth / 2;
  for (let i = ARROW_EVERY; i < points.length - 1; i += ARROW_EVERY) {
    const pt = points[i]!;
    if (pt.timeMs <= nowMs || pt.timeMs - nowMs > futureMs) continue;
    const a = points[i - 1]!;
    const b = points[i + 1]!;
    const ax = p.x(a.longitudeDeg);
    const bx = p.x(b.longitudeDeg);
    if (Math.abs(bx - ax) > half) continue;
    const angle = Math.atan2(p.y(b.latitudeDeg) - p.y(a.latitudeDeg), bx - ax);
    const x = p.x(pt.longitudeDeg);
    const y = p.y(pt.latitudeDeg);
    ctx.save();
    ctx.translate(x, y);
    ctx.rotate(angle);
    ctx.beginPath();
    ctx.moveTo(5, 0);
    ctx.lineTo(-3, -3.5);
    ctx.lineTo(-1.5, 0);
    ctx.lineTo(-3, 3.5);
    ctx.closePath();
    ctx.fill();
    ctx.restore();
  }
  ctx.globalAlpha = 1;
}

/** Observer: a diamond with a ring, green while inside the selected object's footprint. */
function drawObserver(ctx: CanvasRenderingContext2D, p: Projector, observer: ObserverLocation, inside: boolean): void {
  const x = p.x(observer.longitudeDeg);
  const y = p.y(observer.latitudeDeg);
  const color = inside ? GT_COLORS.observerVisible : GT_COLORS.observer;
  ctx.save();
  ctx.translate(x, y);
  ctx.rotate(Math.PI / 4);
  ctx.fillStyle = color;
  ctx.fillRect(-3.5, -3.5, 7, 7);
  ctx.globalAlpha = 0.85;
  ctx.strokeStyle = color;
  ctx.lineWidth = 1.25;
  ctx.strokeRect(-7, -7, 14, 14);
  ctx.restore();
}

/** Sub-satellite marker, on every world copy that is on screen. */
function drawMarker(
  ctx: CanvasRenderingContext2D,
  p: Projector,
  vp: Viewport,
  sat: MapSatellite,
  selected: boolean,
  input: OverlayInput,
): MarkerHit[] {
  const s = sat.state!;
  const color = CATEGORY_COLORS[sat.record.category];
  const x0 = p.x(s.geodetic.longitudeDeg);
  const y = p.y(s.geodetic.latitudeDeg);
  const hits: MarkerHit[] = [];
  for (const x of [x0, x0 - p.worldWidth, x0 + p.worldWidth]) {
    if (x < -40 || x > vp.width + 40) continue;
    hits.push({ noradId: sat.record.noradId, x, y });
    if (selected) {
      const t = (input.clockS % 1.6) / 1.6;
      ctx.globalAlpha = 0.7 * (1 - t);
      ctx.strokeStyle = color;
      ctx.lineWidth = 1.25;
      ctx.beginPath();
      ctx.arc(x, y, 7 * (1 + 1.8 * t), 0, 2 * Math.PI);
      ctx.stroke();
      ctx.globalAlpha = 1;
      ctx.lineWidth = 1.75;
      ctx.beginPath();
      ctx.arc(x, y, 7, 0, 2 * Math.PI);
      ctx.stroke();
      ctx.fillStyle = GT_COLORS.subPoint;
      ctx.beginPath();
      ctx.arc(x, y, 3.5, 0, 2 * Math.PI);
      ctx.fill();
    } else {
      ctx.fillStyle = color;
      ctx.strokeStyle = GT_COLORS.halo;
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.arc(x, y, 3.5, 0, 2 * Math.PI);
      ctx.stroke();
      ctx.fill();
    }
    if (input.labels) drawLabel(ctx, sat.record.name, x + (selected ? 10 : 6), y, selected ? GT_COLORS.label : color, selected);
  }
  return hits;
}

function drawLabel(ctx: CanvasRenderingContext2D, text: string, x: number, y: number, color: string, strong: boolean): void {
  ctx.font = `${strong ? 600 : 500} 10px ui-monospace, SFMono-Regular, Menlo, monospace`;
  ctx.textBaseline = 'middle';
  ctx.lineWidth = 3;
  ctx.strokeStyle = GT_COLORS.halo;
  ctx.globalAlpha = 0.85;
  ctx.strokeText(text, x, y);
  ctx.globalAlpha = 1;
  ctx.fillStyle = color;
  ctx.fillText(text, x, y);
}

/** The marker nearest to (x, y) within `radius` px, if any. */
export function hitTest(hits: readonly MarkerHit[], x: number, y: number, radius = 9): number | null {
  let best: number | null = null;
  let bestD = radius * radius;
  for (const h of hits) {
    const d = (h.x - x) ** 2 + (h.y - y) ** 2;
    if (d <= bestD) {
      bestD = d;
      best = h.noradId;
    }
  }
  return best;
}
