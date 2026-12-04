import { describe, expect, it } from 'vitest';
import { computeFootprint } from '../../core/orbit/footprint';
import { geodeticToEcef } from '../../core/orbit/coordinate-transformations';
import {
  clampView,
  footprintRing,
  latitudeFromMercatorY,
  mapRect,
  MAX_LAT_DEG,
  MAX_Y,
  mercatorY,
  panView,
  projector,
  screenToGeo,
  worldCopies,
  wrapPi,
  zoomViewAt,
} from '../../components/ground-track/mercator';

const VP = { width: 900, height: 340 };

describe('mercator projection', () => {
  it('maps the equator to 0 and the square edge to pi', () => {
    expect(mercatorY(0)).toBeCloseTo(0, 12);
    expect(mercatorY(MAX_LAT_DEG)).toBeCloseTo(MAX_Y, 9);
    expect(mercatorY(-MAX_LAT_DEG)).toBeCloseTo(-MAX_Y, 9);
    // Latitudes past the square are clamped, not infinite.
    expect(mercatorY(90)).toBeCloseTo(MAX_Y, 9);
  });

  it('round-trips latitude', () => {
    for (const lat of [-80, -45.5, -1, 0, 12.3, 51.6, 84]) {
      expect(latitudeFromMercatorY(mercatorY(lat))).toBeCloseTo(lat, 9);
    }
  });

  it('wraps angles to [-pi, pi)', () => {
    expect(wrapPi(Math.PI)).toBeCloseTo(-Math.PI, 12);
    expect(wrapPi(3 * Math.PI + 0.1)).toBeCloseTo(-Math.PI + 0.1, 12);
    expect(wrapPi(-0.2)).toBeCloseTo(-0.2, 12);
  });
});

describe('map view', () => {
  it('fits the whole world inside the canvas at zoom 1', () => {
    const p = projector({ centerLonDeg: 0, centerY: 0, zoom: 1 }, VP);
    // Wide canvas: the square fits the height and is centered, with margins left and right.
    expect(p.worldWidth).toBeCloseTo(VP.height, 9);
    expect(p.x(0)).toBeCloseTo(VP.width / 2, 9);
    expect(p.x(90)).toBeCloseTo(VP.width / 2 + VP.height / 4, 9);
    expect(p.y(0)).toBeCloseTo(VP.height / 2, 9);
    expect(p.y(45)).toBeLessThan(VP.height / 2);
    expect(p.worldY(MAX_Y)).toBeCloseTo(0, 9);
    expect(p.worldY(-MAX_Y)).toBeCloseTo(VP.height, 9);
  });

  it('fits a tall canvas by its width', () => {
    const tall = { width: 300, height: 500 };
    const v = clampView({ centerLonDeg: 0, centerY: 2, zoom: 1 }, tall);
    expect(v.centerY).toBe(0);
    const r = mapRect(v, tall);
    expect(r.left).toBeCloseTo(0, 9);
    expect(r.right).toBeCloseTo(300, 9);
    expect(r.top).toBeCloseTo(100, 9);
    expect(r.bottom).toBeCloseTo(400, 9);
  });

  it('gives the map rectangle, growing to the canvas as it zooms in', () => {
    const fitted = mapRect({ centerLonDeg: 40, centerY: 0, zoom: 1 }, VP);
    expect(fitted.left).toBeCloseTo((VP.width - VP.height) / 2, 9);
    expect(fitted.right).toBeCloseTo((VP.width + VP.height) / 2, 9);
    expect(fitted.top).toBeCloseTo(0, 9);
    expect(fitted.bottom).toBeCloseTo(VP.height, 9);
    const zoomed = mapRect(clampView({ centerLonDeg: 40, centerY: 0, zoom: 4 }, VP), VP);
    expect(zoomed).toEqual({ left: 0, top: 0, right: VP.width, bottom: VP.height });
  });

  it('recomputes the fit when the canvas resizes', () => {
    const view = { centerLonDeg: 0, centerY: 0, zoom: 1 };
    for (const vp of [VP, { width: 1200, height: 600 }, { width: 400, height: 380 }]) {
      const r = mapRect(view, vp);
      expect(r.right - r.left).toBeCloseTo(Math.min(vp.width, vp.height), 9);
      expect(r.bottom - r.top).toBeCloseTo(Math.min(vp.width, vp.height), 9);
    }
  });

  it('wraps longitudes around the view center', () => {
    const p = projector({ centerLonDeg: 170, centerY: 0, zoom: 1 }, VP);
    // -170 is 20 degrees east of 170, across the antimeridian.
    expect(p.x(-170)).toBeCloseTo(VP.width / 2 + (20 / 360) * p.worldWidth, 9);
  });

  it('keeps zoom in range and the map square covering the canvas', () => {
    const v = clampView({ centerLonDeg: 540, centerY: 10, zoom: 0.2 }, VP);
    expect(v.zoom).toBe(1);
    expect(v.centerLonDeg).toBe(180);
    const p = projector(v, VP);
    expect(p.worldY(MAX_Y)).toBeLessThanOrEqual(1e-9);
    expect(p.worldY(-MAX_Y)).toBeGreaterThanOrEqual(VP.height - 1e-9);
  });

  it('zooms about the cursor', () => {
    const v0 = clampView({ centerLonDeg: 10, centerY: 0.3, zoom: 2 }, VP);
    const before = screenToGeo(v0, VP, 700, 120);
    const v1 = zoomViewAt(v0, VP, 700, 120, 1.7);
    const after = screenToGeo(v1, VP, 700, 120);
    expect(v1.zoom).toBeCloseTo(3.4, 9);
    expect(after.lonDeg).toBeCloseTo(before.lonDeg, 9);
    expect(after.latDeg).toBeCloseTo(before.latDeg, 9);
  });

  it('pans with the drag', () => {
    const v0 = clampView({ centerLonDeg: 0, centerY: 0, zoom: 1 }, VP);
    const v1 = panView(v0, VP, VP.height / 4, 0);
    expect(v1.centerLonDeg).toBeCloseTo(-90, 9);
  });

  it('does not zoom out past the fitted world', () => {
    const v = zoomViewAt(clampView({ centerLonDeg: 0, centerY: 0, zoom: 1 }, VP), VP, 100, 50, 0.5);
    expect(v.zoom).toBe(1);
    expect(v.centerY).toBe(0);
  });

  it('lists the world copies on screen', () => {
    const view = { centerLonDeg: 170, centerY: 0, zoom: 1 };
    // The whole world (x in [-pi, pi]) needs the copy shifted east too, to fill the right part of the map.
    expect(worldCopies(view, VP, -Math.PI, Math.PI)).toEqual([0, 1]);
    // A small shape at lon -100 (90 degrees east of 170 across the date line) is drawn only on the east copy.
    const r = (-100 * Math.PI) / 180;
    expect(worldCopies(view, VP, r - 0.01, r + 0.01)).toEqual([1]);
    // Zoomed in on 170 E, the canvas spans about 170 E +/- 80 degrees: lon -100 is off screen.
    expect(worldCopies({ ...view, zoom: 6 }, VP, r - 0.01, r + 0.01)).toEqual([]);
  });
});

describe('footprintRing', () => {
  it('unwraps a footprint straddling the date line', () => {
    const sat = geodeticToEcef({ latitudeDeg: 10, longitudeDeg: 179, altitudeKm: 420 });
    const fp = computeFootprint(sat, 0)!;
    const ring = footprintRing(fp.boundary, fp.subSatellite.latitudeDeg, fp.subSatellite.longitudeDeg)!;
    expect(ring.points.length).toBe(fp.boundary.length * 2);
    // Continuous: about 2 x 20 degrees wide, not 360.
    const widthDeg = ((ring.xMax - ring.xMin) * 180) / Math.PI;
    expect(widthDeg).toBeGreaterThan(30);
    expect(widthDeg).toBeLessThan(60);
    // Centered on the sub-point's longitude, not split around +/-180.
    const midDeg = (((ring.xMax + ring.xMin) / 2) * 180) / Math.PI;
    expect(midDeg).toBeCloseTo(179, 0);
  });

  it('closes a footprint containing the north pole along the top edge', () => {
    const sat = geodeticToEcef({ latitudeDeg: 80, longitudeDeg: 30, altitudeKm: 800 });
    const fp = computeFootprint(sat, 0)!;
    const ring = footprintRing(fp.boundary, fp.subSatellite.latitudeDeg, fp.subSatellite.longitudeDeg)!;
    const n = fp.boundary.length;
    expect(ring.points.length).toBe((n + 3) * 2);
    // The cap points sit above the map square.
    expect(ring.points[(n + 1) * 2 + 1]).toBeGreaterThan(MAX_Y);
    expect(ring.points[(n + 2) * 2 + 1]).toBeGreaterThan(MAX_Y);
    // And the ring spans the full 360 degrees of longitude.
    expect(ring.xMax - ring.xMin).toBeCloseTo(2 * Math.PI, 6);
  });

  it('closes a footprint containing the south pole along the bottom edge', () => {
    const sat = geodeticToEcef({ latitudeDeg: -85, longitudeDeg: -120, altitudeKm: 700 });
    const fp = computeFootprint(sat, 0)!;
    const ring = footprintRing(fp.boundary, fp.subSatellite.latitudeDeg, fp.subSatellite.longitudeDeg)!;
    const n = fp.boundary.length;
    expect(ring.points[(n + 1) * 2 + 1]).toBeLessThan(-MAX_Y);
  });
});
