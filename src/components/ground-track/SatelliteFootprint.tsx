import { useFrame } from '@react-three/fiber';
import { useEffect, useMemo, useRef, type RefObject } from 'react';
import type { Footprint } from '../../core/orbit/footprint';
import { BufferAttribute, BufferGeometry, Color, DoubleSide, Mesh, MeshBasicMaterial, Vector3 } from 'three';
import { Line2 } from 'three/examples/jsm/lines/Line2.js';
import { LineGeometry } from 'three/examples/jsm/lines/LineGeometry.js';
import { LineMaterial } from 'three/examples/jsm/lines/LineMaterial.js';
import { updateLinePositions } from './line-buffers';
import { geoToVector, GT_COLORS, LIFT } from './scene-geometry';
import { SELECTED_FOOTPRINT, type TrackModel } from './track-model';

/** Boundary points per footprint (the model's detail for the selected object). */
const BOUNDARY_POINTS = SELECTED_FOOTPRINT.points;
/** Concentric rings in the translucent fill, so large footprints follow the curved surface. */
const FILL_RINGS = 12;

const outlineScratch = new Float32Array((BOUNDARY_POINTS + 1) * 3);
const tmpV = new Vector3();
const tmpCenter = new Vector3();
const tmpEdge = new Vector3();

/**
 * Coverage footprint of the selected satellite: the boundary from
 * `computeFootprint` (true minimum-elevation contour) as a line, plus a
 * translucent fill. Geometry is rewritten only when the model produces a new
 * footprint. The footprint turns green while the observer is inside it.
 */
export function SatelliteFootprint({ model }: { model: RefObject<TrackModel> }) {
  const outline = useMemo(() => {
    const material = new LineMaterial({ color: GT_COLORS.footprint, linewidth: 1.5, worldUnits: false, transparent: true, opacity: 0.95 });
    const line = new Line2(new LineGeometry(), material);
    line.visible = false;
    line.renderOrder = 4;
    return line;
  }, []);

  const fill = useMemo(() => {
    // Grid of (FILL_RINGS + 1) rings x BOUNDARY_POINTS; ring 0 collapses to the center.
    const geometry = new BufferGeometry();
    const vertexCount = (FILL_RINGS + 1) * BOUNDARY_POINTS;
    geometry.setAttribute('position', new BufferAttribute(new Float32Array(vertexCount * 3), 3));
    const index: number[] = [];
    for (let k = 0; k < FILL_RINGS; k++) {
      for (let i = 0; i < BOUNDARY_POINTS; i++) {
        const a = k * BOUNDARY_POINTS + i;
        const b = k * BOUNDARY_POINTS + ((i + 1) % BOUNDARY_POINTS);
        const c = a + BOUNDARY_POINTS;
        const d = b + BOUNDARY_POINTS;
        index.push(a, c, d, a, d, b);
      }
    }
    geometry.setIndex(index);
    const material = new MeshBasicMaterial({
      color: GT_COLORS.footprint,
      transparent: true,
      opacity: 0.1,
      depthWrite: false,
      side: DoubleSide,
    });
    const mesh = new Mesh(geometry, material);
    mesh.visible = false;
    mesh.frustumCulled = false;
    mesh.renderOrder = 3;
    return mesh;
  }, []);

  useEffect(
    () => () => {
      outline.geometry.dispose();
      outline.material.dispose();
      fill.geometry.dispose();
      (fill.material as MeshBasicMaterial).dispose();
    },
    [outline, fill],
  );

  const seen = useRef<Footprint | null>(null);
  const wasInside = useRef<boolean | null>(null);

  useFrame(() => {
    const sel = model.current.selected;
    const fp = sel?.state ? sel.footprint : null;
    const inside = !!sel?.observerInside;
    if (fp !== seen.current) {
      seen.current = fp;
      const ok = !!fp && fp.boundary.length === BOUNDARY_POINTS;
      outline.visible = ok;
      fill.visible = ok;
      if (fp && ok) {
        // Outline: closed loop, written in place (it changes every frame in fast playback).
        const pts = outlineScratch;
        const v = tmpV;
        for (let i = 0; i <= BOUNDARY_POINTS; i++) {
          const b = fp.boundary[i % BOUNDARY_POINTS]!;
          geoToVector(b.latitudeDeg, b.longitudeDeg, LIFT.footprintLine, v).toArray(pts, i * 3);
        }
        updateLinePositions(outline.geometry, pts);

        // Fill: interpolate from the sub-satellite direction to each boundary
        // direction and push back onto the sphere.
        const center = geoToVector(fp.subSatellite.latitudeDeg, fp.subSatellite.longitudeDeg, 1, tmpCenter);
        const edge = tmpEdge;
        const pos = fill.geometry.getAttribute('position') as BufferAttribute;
        for (let i = 0; i < BOUNDARY_POINTS; i++) {
          const b = fp.boundary[i]!;
          geoToVector(b.latitudeDeg, b.longitudeDeg, 1, edge);
          for (let k = 0; k <= FILL_RINGS; k++) {
            v.copy(center).lerp(edge, k / FILL_RINGS).setLength(LIFT.footprintFill);
            pos.setXYZ(k * BOUNDARY_POINTS + i, v.x, v.y, v.z);
          }
        }
        pos.needsUpdate = true;
      }
    }
    if (inside !== wasInside.current) {
      wasInside.current = inside;
      const color = new Color(inside ? GT_COLORS.footprintVisible : GT_COLORS.footprint);
      outline.material.color.copy(color);
      const fillMat = fill.material as MeshBasicMaterial;
      fillMat.color.copy(color);
      fillMat.opacity = inside ? 0.16 : 0.08;
    }
  });

  return (
    <>
      <primitive object={fill} />
      <primitive object={outline} />
    </>
  );
}
