/**
 * Web Mercator math for the 2D ground-track map. Pure functions, no DOM, so
 * they can be unit tested (src/tests/ground-track/mercator.test.ts).
 *
 * World units: x = longitude in radians, y = Mercator northing
 * ln(tan(pi/4 + lat/2)). Latitude is clamped to +/-MAX_LAT_DEG, where y = +/-pi,
 * so the whole world is a 2pi x 2pi square.
 *
 * Screen units: CSS pixels, x right, y down. The map wraps horizontally: any
 * longitude can be centered, and the antimeridian is just another meridian.
 * At zoom 1 the whole square fits the canvas (its shorter side), so the
 * entire world is visible without panning. While the world is narrower than
 * the canvas, only the copy centered on the canvas is shown (`mapRect`), so
 * each point appears at most once.
 */
import { DEG_TO_RAD, RAD_TO_DEG } from '../../core/orbit/constants';
import { wrapLongitudeDeg } from '../../core/orbit/coordinate-transformations';

/** Latitude where the Web Mercator square ends (y = pi). */
export const MAX_LAT_DEG = 85.0511287798066;
export const MAX_Y = Math.PI;
export const MAX_ZOOM = 16;
const TWO_PI = 2 * Math.PI;

export interface MapView {
  /** Longitude at the canvas center, degrees, (-180, 180]. */
  centerLonDeg: number;
  /** Mercator northing at the canvas center. */
  centerY: number;
  /** 1 = whole world fits the canvas; up to MAX_ZOOM. */
  zoom: number;
}

export interface Viewport {
  width: number;
  height: number;
}

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

/** Wraps an angle in radians to [-pi, pi). */
export function wrapPi(rad: number): number {
  return ((((rad + Math.PI) % TWO_PI) + TWO_PI) % TWO_PI) - Math.PI;
}

/** Mercator northing for a geodetic latitude (clamped to the map square). */
export function mercatorY(latDeg: number): number {
  const lat = clamp(latDeg, -MAX_LAT_DEG, MAX_LAT_DEG) * DEG_TO_RAD;
  return Math.log(Math.tan(Math.PI / 4 + lat / 2));
}

/** Inverse of `mercatorY`, degrees. */
export function latitudeFromMercatorY(y: number): number {
  return (2 * Math.atan(Math.exp(y)) - Math.PI / 2) * RAD_TO_DEG;
}

/** Pixels per world unit (radian) at zoom 1: the 2pi x 2pi square fits inside the canvas. */
export function baseScale(vp: Viewport): number {
  return Math.max(1, Math.min(vp.width, vp.height)) / TWO_PI;
}

export function viewScale(view: MapView, vp: Viewport): number {
  return baseScale(vp) * view.zoom;
}

/** Keeps the zoom in range and the map square covering the canvas vertically. */
export function clampView(view: MapView, vp: Viewport): MapView {
  const zoom = clamp(Number.isFinite(view.zoom) ? view.zoom : 1, 1, MAX_ZOOM);
  const half = vp.height / 2 / (baseScale(vp) * zoom);
  const centerY = half >= MAX_Y ? 0 : clamp(Number.isFinite(view.centerY) ? view.centerY : 0, -MAX_Y + half, MAX_Y - half);
  return { centerLonDeg: wrapLongitudeDeg(Number.isFinite(view.centerLonDeg) ? view.centerLonDeg : 0), centerY, zoom };
}

/** Screen rectangle the map occupies: the canvas, less any margin where the world is smaller than it. */
export interface MapRect {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

export function mapRect(view: MapView, vp: Viewport): MapRect {
  const s = viewScale(view, vp);
  const halfW = Math.PI * s;
  const top = vp.height / 2 - (MAX_Y - view.centerY) * s;
  const bottom = vp.height / 2 + (MAX_Y + view.centerY) * s;
  return {
    left: Math.max(0, vp.width / 2 - halfW),
    right: Math.min(vp.width, vp.width / 2 + halfW),
    top: Math.max(0, top),
    bottom: Math.min(vp.height, bottom),
  };
}

/** Geodetic degrees to screen pixels for one view. */
export interface Projector {
  /** Pixels per world unit. */
  scale: number;
  /** Width of one copy of the world, px. */
  worldWidth: number;
  /** Screen x of a longitude, on the copy nearest the canvas center. */
  x(lonDeg: number): number;
  y(latDeg: number): number;
  /** Screen x of world x (radians, unwrapped) on world copy `k`. */
  worldX(xRad: number, k: number): number;
  /** Screen y of a Mercator northing. */
  worldY(y: number): number;
}

export function projector(view: MapView, vp: Viewport): Projector {
  const s = viewScale(view, vp);
  const cx = vp.width / 2;
  const cy = vp.height / 2;
  const c = view.centerLonDeg * DEG_TO_RAD;
  return {
    scale: s,
    worldWidth: TWO_PI * s,
    x: (lonDeg) => cx + wrapPi(lonDeg * DEG_TO_RAD - c) * s,
    y: (latDeg) => cy - (mercatorY(latDeg) - view.centerY) * s,
    worldX: (xRad, k) => cx + (xRad - c + k * TWO_PI) * s,
    worldY: (y) => cy - (y - view.centerY) * s,
  };
}

/**
 * World copies (multiples of 2pi in x) on which a shape spanning
 * [xMinRad, xMaxRad] (unwrapped longitude, radians) overlaps the map on screen.
 */
export function worldCopies(view: MapView, vp: Viewport, xMinRad: number, xMaxRad: number): number[] {
  const s = viewScale(view, vp);
  const c = view.centerLonDeg * DEG_TO_RAD;
  const cx = vp.width / 2;
  const { left, right } = mapRect(view, vp);
  // On copy k the shape covers screen [cx + (xMin - c + 2pi k) s, cx + (xMax - c + 2pi k) s].
  const kMin = Math.ceil(((left - cx) / s - xMaxRad + c) / TWO_PI);
  const kMax = Math.floor(((right - cx) / s - xMinRad + c) / TWO_PI);
  const out: number[] = [];
  for (let k = kMin; k <= kMax; k++) out.push(k + 0); // + 0 turns -0 into 0
  return out;
}

/** Geodetic position under a screen point (latitude clamped to the map square). */
export function screenToGeo(view: MapView, vp: Viewport, px: number, py: number): { lonDeg: number; latDeg: number; y: number } {
  const s = viewScale(view, vp);
  const y = clamp(view.centerY - (py - vp.height / 2) / s, -MAX_Y, MAX_Y);
  return {
    lonDeg: wrapLongitudeDeg(view.centerLonDeg + ((px - vp.width / 2) / s) * RAD_TO_DEG),
    latDeg: latitudeFromMercatorY(y),
    y,
  };
}

/** Moves the view by a drag of (dx, dy) pixels. */
export function panView(view: MapView, vp: Viewport, dx: number, dy: number): MapView {
  const s = viewScale(view, vp);
  return clampView({ ...view, centerLonDeg: view.centerLonDeg - (dx / s) * RAD_TO_DEG, centerY: view.centerY + dy / s }, vp);
}

/** Zooms by `factor`, keeping the world point under (px, py) fixed on screen. */
export function zoomViewAt(view: MapView, vp: Viewport, px: number, py: number, factor: number): MapView {
  const zoom = clamp(view.zoom * factor, 1, MAX_ZOOM);
  const s0 = viewScale(view, vp);
  const s1 = baseScale(vp) * zoom;
  const dx = px - vp.width / 2;
  const dy = py - vp.height / 2;
  // World point under the cursor stays put: center moves by the cursor offset times (1/s0 - 1/s1).
  const k = 1 / s0 - 1 / s1;
  return clampView(
    { centerLonDeg: view.centerLonDeg + dx * k * RAD_TO_DEG, centerY: view.centerY - dy * k, zoom },
    vp,
  );
}

/** A closed footprint outline in world units, ready to fill. */
export interface FootprintRing {
  /** Flat [x0, y0, x1, y1, ...], x unwrapped radians, y Mercator northing. */
  points: Float64Array;
  xMin: number;
  xMax: number;
}

/** Beyond the map square, so a pole cap closes outside the visible map. */
const POLE_EDGE_Y = MAX_Y + 0.5;

/**
 * Turns a footprint boundary (ordered around the sub-satellite point) into a
 * fillable Mercator ring. Longitudes are unwrapped so the ring never jumps
 * across the antimeridian; it may extend past +/-180 and is drawn once per
 * world copy.
 *
 * A footprint that contains a pole does not close on itself in longitude: its
 * boundary winds a full 360 degrees around. It is closed along the map's top
 * (north pole) or bottom (south pole) edge instead, so the fill covers the cap.
 */
export function footprintRing(
  boundary: readonly { latitudeDeg: number; longitudeDeg: number }[],
  subLatDeg: number,
  subLonDeg: number,
): FootprintRing | null {
  const n = boundary.length;
  if (n < 3) return null;
  const xs = new Float64Array(n);
  const ys = new Float64Array(n);
  let lon = subLonDeg + wrapLongitudeDeg(boundary[0]!.longitudeDeg - subLonDeg);
  for (let i = 0; i < n; i++) {
    const b = boundary[i]!;
    if (i > 0) lon += wrapLongitudeDeg(b.longitudeDeg - boundary[i - 1]!.longitudeDeg);
    xs[i] = lon * DEG_TO_RAD;
    ys[i] = mercatorY(b.latitudeDeg);
  }
  const windingDeg = lon + wrapLongitudeDeg(boundary[0]!.longitudeDeg - boundary[n - 1]!.longitudeDeg) - xs[0]! * RAD_TO_DEG;
  const polar = Math.abs(windingDeg) > 180;

  const count = polar ? n + 3 : n;
  const points = new Float64Array(count * 2);
  for (let i = 0; i < n; i++) {
    points[i * 2] = xs[i]!;
    points[i * 2 + 1] = ys[i]!;
  }
  if (polar) {
    const north = subLatDeg !== 0 ? subLatDeg > 0 : windingDeg < 0;
    const edge = north ? POLE_EDGE_Y : -POLE_EDGE_Y;
    const closeX = xs[0]! + windingDeg * DEG_TO_RAD;
    points.set([closeX, ys[0]!, closeX, edge, xs[0]!, edge], n * 2);
  }
  let xMin = Infinity;
  let xMax = -Infinity;
  for (let i = 0; i < count; i++) {
    const x = points[i * 2]!;
    if (x < xMin) xMin = x;
    if (x > xMax) xMax = x;
  }
  return { points, xMin, xMax };
}
