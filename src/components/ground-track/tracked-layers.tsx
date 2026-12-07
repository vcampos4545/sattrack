/**
 * Layers for the other objects drawn with the "Tracked only" filter on (up to
 * MAX_TRACKED_SATELLITES, everything except the selected object, which keeps
 * its own layers). Each layer is one draw call for all of them:
 *
 * - tracks: one merged fat-line segment geometry, faded toward "now" like the
 *   selected track but in each object's category color;
 * - footprints: one merged outline and one merged translucent fill, a
 *   fixed-size slot per object;
 * - markers: two instanced circles (dark halo, colored dot).
 *
 * Geometry is rewritten only for the objects whose track or footprint the
 * model replaced, and only those ranges are uploaded. Names and click targets
 * are handled by `MarkerOverlay`, which projects every drawn marker to the
 * screen once per frame.
 */
import { useFrame, useThree } from '@react-three/fiber';
import { useEffect, useMemo, useRef, type RefObject } from 'react';
import {
  BufferAttribute,
  BufferGeometry,
  CircleGeometry,
  Color,
  DoubleSide,
  InstancedBufferAttribute,
  InstancedMesh,
  Matrix4,
  Mesh,
  MeshBasicMaterial,
  Quaternion,
  Sphere,
  Vector3,
} from 'three';
import { LineMaterial } from 'three/examples/jsm/lines/LineMaterial.js';
import { LineSegments2 } from 'three/examples/jsm/lines/LineSegments2.js';
import { LineSegmentsGeometry } from 'three/examples/jsm/lines/LineSegmentsGeometry.js';
import { splitIndex } from '../../core/orbit/ground-track';
import type { Footprint } from '../../core/orbit/footprint';
import { getSimTimeMs } from '../../stores/time-store';
import { CATEGORY_COLORS } from '../../utils/category-colors';
import { commitSegments, segmentBuffers } from './line-buffers';
import { geoToVector, GLOBE_RADIUS, GT_COLORS, LIFT } from './scene-geometry';
import { MAX_TRACKED_SATELLITES, OTHER_FOOTPRINT, type GroundTrackSamples, type TrackedSatellite, type TrackModel } from './track-model';

const FADE = new Color(GT_COLORS.fade);
const tmpColor = new Color();
const tmpV = new Vector3();
/** Everything here lies on or just above the unit globe. */
const BOUNDS = new Sphere(new Vector3(), GLOBE_RADIUS * 1.01);

/** Objects drawn by these layers: shown, propagated, and not the selection. */
function forEachOther(model: TrackModel, fn: (sat: TrackedSatellite) => void): void {
  for (const sat of model.satellites) if (sat !== model.selected && sat.state) fn(sat);
}

const categoryColor = (sat: TrackedSatellite) => new Color(CATEGORY_COLORS[sat.record.category]);

/** Grows a [first, end) range to include [a, b). */
function widen(range: [number, number] | null, a: number, b: number): [number, number] {
  return range ? [Math.min(range[0], a), Math.max(range[1], b)] : [a, b];
}

// ---------------------------------------------------------------------------
// Tracks

/** Track segment positions, cached per sampled track (they never change once sampled). */
const segmentCache = new WeakMap<GroundTrackSamples, Float32Array>();

function trackSegments(track: GroundTrackSamples): Float32Array {
  let seg = segmentCache.get(track);
  if (seg) return seg;
  const { points } = track;
  seg = new Float32Array((points.length - 1) * 6);
  const v = tmpV;
  for (let i = 0; i < points.length; i++) {
    const p = points[i]!;
    geoToVector(p.latitudeDeg, p.longitudeDeg, LIFT.otherTrack, v);
    // Point i ends segment i - 1 and starts segment i.
    if (i > 0) v.toArray(seg, (i - 1) * 6 + 3);
    if (i < points.length - 1) v.toArray(seg, i * 6);
  }
  segmentCache.set(track, seg);
  return seg;
}

interface TrackSlot {
  sat: TrackedSatellite;
  track: GroundTrackSamples;
  color: Color;
  /** First segment in the merged buffer. */
  offset: number;
  split: number;
}

/**
 * Past and predicted tracks of the other objects, merged into one fat-line
 * draw call. Positions are rewritten when the set of tracks changes; colors
 * per object when time crosses one of its samples.
 */
export function OtherTracks({ model }: { model: RefObject<TrackModel> }) {
  const line = useMemo(() => {
    const material = new LineMaterial({ vertexColors: true, linewidth: 1.5, worldUnits: false, transparent: true });
    const l = new LineSegments2(new LineSegmentsGeometry(), material);
    l.frustumCulled = false;
    l.visible = false;
    l.renderOrder = 2;
    return l;
  }, []);
  useEffect(
    () => () => {
      line.geometry.dispose();
      line.material.dispose();
    },
    [line],
  );
  const slots = useRef<TrackSlot[]>([]);
  /** The position array last written, to notice when the buffers were reallocated. */
  const written = useRef<Float32Array | null>(null);

  useFrame(() => {
    const geometry = line.geometry;
    const prev = slots.current;
    const next: TrackSlot[] = [];
    let total = 0;
    let layoutChanged = false;
    forEachOther(model.current, (sat) => {
      const track = sat.track;
      if (!track || track.points.length < 2) return;
      const old = prev[next.length];
      const same = old && old.sat === sat && old.track === track && old.offset === total;
      if (!same) layoutChanged = true;
      next.push(same ? old : { sat, track, color: categoryColor(sat), offset: total, split: -1 });
      total += track.points.length - 1;
    });
    if (next.length !== prev.length) layoutChanged = true;
    slots.current = next;
    line.visible = total > 0;
    if (total === 0) return;

    const buffers = segmentBuffers(geometry, total);
    // New (grown) buffers start empty: every slot is written again.
    const fresh = buffers.positions !== written.current;
    written.current = buffers.positions;
    let positionRange: [number, number] | null = null;
    let colorRange: [number, number] | null = null;
    const now = getSimTimeMs();
    for (let s = 0; s < next.length; s++) {
      const slot = next[s]!;
      const segs = slot.track.points.length - 1;
      if (fresh || (layoutChanged && prev[s] !== slot)) {
        buffers.positions.set(trackSegments(slot.track), slot.offset * 6);
        positionRange = widen(positionRange, slot.offset, slot.offset + segs);
        slot.split = -1;
      }
      const split = splitIndex(slot.track.points, now);
      if (split === slot.split) continue;
      slot.split = split;
      writeTrackColors(buffers.colors, slot, now);
      colorRange = widen(colorRange, slot.offset, slot.offset + segs);
    }
    commitSegments(geometry, total, positionRange, colorRange);
  });

  return <primitive object={line} />;
}

/** Per-segment colors for one track: category color, fading away from "now" (dimmer than the selection). */
function writeTrackColors(colors: Float32Array, slot: TrackSlot, now: number): void {
  const { points, pastMs, futureMs } = slot.track;
  const c = tmpColor;
  const base = slot.offset * 6;
  for (let i = 0; i < points.length; i++) {
    const dt = points[i]!.timeMs - now;
    const f = dt <= 0 ? Math.min(1, -dt / Math.max(1, pastMs)) : Math.min(1, dt / Math.max(1, futureMs));
    c.copy(slot.color).lerp(FADE, dt <= 0 ? 0.45 + 0.5 * f : 0.25 + 0.7 * f);
    if (i > 0) c.toArray(colors, base + (i - 1) * 6 + 3);
    if (i < points.length - 1) c.toArray(colors, base + i * 6);
  }
}

// ---------------------------------------------------------------------------
// Footprints

/** Boundary points per footprint slot (the model's detail for non-selected objects). */
const FP_POINTS = OTHER_FOOTPRINT.points;
/** Concentric rings in each fill, so large footprints follow the curved surface. */
const FP_RINGS = 12;
const FP_VERTS = (FP_RINGS + 1) * FP_POINTS;
const FP_INDICES = FP_RINGS * FP_POINTS * 6;

interface FootprintSlot {
  sat: TrackedSatellite;
  footprint: Footprint;
  inside: boolean;
}

/**
 * Coverage footprints of the other objects: one merged outline and one merged
 * fill, a fixed slot per object. A slot is rewritten when its object gets a
 * new footprint or the observer enters or leaves it (brighter while inside).
 */
export function OtherFootprints({ model }: { model: RefObject<TrackModel> }) {
  const outline = useMemo(() => {
    const material = new LineMaterial({ vertexColors: true, linewidth: 1, worldUnits: false, transparent: true, opacity: 0.85 });
    const l = new LineSegments2(new LineSegmentsGeometry(), material);
    l.frustumCulled = false;
    l.visible = false;
    l.renderOrder = 1;
    return l;
  }, []);
  const fill = useMemo(() => {
    const geometry = new BufferGeometry();
    const n = MAX_TRACKED_SATELLITES;
    geometry.setAttribute('position', new BufferAttribute(new Float32Array(n * FP_VERTS * 3), 3));
    geometry.setAttribute('color', new BufferAttribute(new Float32Array(n * FP_VERTS * 3), 3));
    const index = new Uint32Array(n * FP_INDICES);
    let o = 0;
    for (let slot = 0; slot < n; slot++) {
      const v0 = slot * FP_VERTS;
      for (let k = 0; k < FP_RINGS; k++) {
        for (let i = 0; i < FP_POINTS; i++) {
          const a = v0 + k * FP_POINTS + i;
          const b = v0 + k * FP_POINTS + ((i + 1) % FP_POINTS);
          index.set([a, a + FP_POINTS, b + FP_POINTS, a, b + FP_POINTS, b], o);
          o += 6;
        }
      }
    }
    geometry.setIndex(new BufferAttribute(index, 1));
    geometry.setDrawRange(0, 0);
    geometry.boundingSphere = BOUNDS.clone();
    const material = new MeshBasicMaterial({
      vertexColors: true,
      transparent: true,
      opacity: 0.09,
      depthWrite: false,
      side: DoubleSide,
      // Very large footprints (GEO) span many degrees per ring; keep their flat triangles off the globe.
      polygonOffset: true,
      polygonOffsetFactor: -1,
      polygonOffsetUnits: -4,
    });
    const mesh = new Mesh(geometry, material);
    mesh.frustumCulled = false;
    mesh.renderOrder = 0;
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
  const slots = useRef<(FootprintSlot | null)[]>([]);

  useFrame(() => {
    const prev = slots.current;
    const next: FootprintSlot[] = [];
    forEachOther(model.current, (sat) => {
      if (sat.footprint && next.length < MAX_TRACKED_SATELLITES) next.push({ sat, footprint: sat.footprint, inside: sat.observerInside });
    });
    const count = next.length;
    outline.visible = count > 0;
    fill.geometry.setDrawRange(0, count * FP_INDICES);
    if (count === 0) {
      slots.current = [];
      return;
    }

    // Fixed capacity: allocated on the first frame, then reused.
    const line = segmentBuffers(outline.geometry, MAX_TRACKED_SATELLITES * FP_POINTS);
    const pos = fill.geometry.getAttribute('position') as BufferAttribute;
    const col = fill.geometry.getAttribute('color') as BufferAttribute;
    let first = -1;
    let end = -1;
    for (let s = 0; s < count; s++) {
      const slot = next[s]!;
      const old = prev[s];
      if (old && old.sat === slot.sat && old.footprint === slot.footprint && old.inside === slot.inside) continue;
      writeFootprintSlot(s, slot, line, pos.array as Float32Array, col.array as Float32Array);
      if (first < 0) first = s;
      end = s + 1;
    }
    slots.current = next;
    if (first >= 0) {
      commitSegments(outline.geometry, count * FP_POINTS, [first * FP_POINTS, end * FP_POINTS], [first * FP_POINTS, end * FP_POINTS]);
      for (const attr of [pos, col]) {
        attr.addUpdateRange(first * FP_VERTS * 3, (end - first) * FP_VERTS * 3);
        attr.needsUpdate = true;
      }
    } else {
      outline.geometry.instanceCount = count * FP_POINTS;
    }
  });

  return (
    <>
      <primitive object={fill} />
      <primitive object={outline} />
    </>
  );
}

const fpCenter = new Vector3();
const fpEdge = new Vector3();
const fpA = new Vector3();
const fpB = new Vector3();

function writeFootprintSlot(
  s: number,
  slot: FootprintSlot,
  line: { positions: Float32Array; colors: Float32Array },
  pos: Float32Array,
  col: Float32Array,
): void {
  const fp = slot.footprint;
  const boundary = fp.boundary;
  // A footprint computed while the object was selected has more points: resample.
  const at = (i: number) => boundary[Math.floor((i * boundary.length) / FP_POINTS) % boundary.length]!;
  const base = categoryColor(slot.sat);
  const lineColor = base.clone().lerp(FADE, slot.inside ? 0.05 : 0.45);
  const fillColor = base.clone().lerp(FADE, slot.inside ? 0 : 0.35);

  const lo = s * FP_POINTS * 6;
  for (let i = 0; i < FP_POINTS; i++) {
    const a = at(i);
    const b = at((i + 1) % FP_POINTS);
    geoToVector(a.latitudeDeg, a.longitudeDeg, LIFT.otherFootprintLine, fpA).toArray(line.positions, lo + i * 6);
    geoToVector(b.latitudeDeg, b.longitudeDeg, LIFT.otherFootprintLine, fpB).toArray(line.positions, lo + i * 6 + 3);
    lineColor.toArray(line.colors, lo + i * 6);
    lineColor.toArray(line.colors, lo + i * 6 + 3);
  }

  // Fill: interpolate from the sub-satellite direction to each boundary direction, back onto the sphere.
  geoToVector(fp.subSatellite.latitudeDeg, fp.subSatellite.longitudeDeg, 1, fpCenter);
  const v0 = s * FP_VERTS;
  for (let i = 0; i < FP_POINTS; i++) {
    const b = at(i);
    geoToVector(b.latitudeDeg, b.longitudeDeg, 1, fpEdge);
    for (let k = 0; k <= FP_RINGS; k++) {
      const v = (v0 + k * FP_POINTS + i) * 3;
      tmpV.copy(fpCenter).lerp(fpEdge, k / FP_RINGS).setLength(LIFT.otherFootprintFill).toArray(pos, v);
      fillColor.toArray(col, v);
    }
  }
}

// ---------------------------------------------------------------------------
// Markers

const Z_AXIS = new Vector3(0, 0, 1);
const tmpQ = new Quaternion();
const tmpM = new Matrix4();
const ONE = new Vector3(1, 1, 1);

/** Sub-satellite points of the other objects: a colored dot on a dark halo, two instanced draws. */
export function OtherMarkers({ model }: { model: RefObject<TrackModel> }) {
  const [halo, dot] = useMemo(() => {
    const make = (radius: number, color: string | null, renderOrder: number) => {
      const material = new MeshBasicMaterial({ color: color ?? '#ffffff', transparent: true, depthWrite: false });
      const mesh = new InstancedMesh(new CircleGeometry(radius, 16), material, MAX_TRACKED_SATELLITES);
      mesh.count = 0;
      mesh.frustumCulled = false;
      mesh.renderOrder = renderOrder;
      // Allocated up front so the shader is built with per-instance colors from the first draw.
      if (!color) mesh.instanceColor = new InstancedBufferAttribute(new Float32Array(MAX_TRACKED_SATELLITES * 3).fill(1), 3);
      return mesh;
    };
    return [make(0.022, GT_COLORS.halo, 7), make(0.016, null, 8)];
  }, []);
  useEffect(
    () => () => {
      for (const m of [halo, dot]) {
        m.geometry.dispose();
        (m.material as MeshBasicMaterial).dispose();
        m.dispose();
      }
    },
    [halo, dot],
  );
  const colored = useRef<(TrackedSatellite | null)[]>([]);

  useFrame(() => {
    let n = 0;
    let colorsChanged = false;
    forEachOther(model.current, (sat) => {
      if (n >= MAX_TRACKED_SATELLITES) return;
      const g = sat.state!.geodetic;
      for (const [mesh, lift] of [
        [halo, LIFT.otherMarkerHalo],
        [dot, LIFT.otherMarker],
      ] as const) {
        geoToVector(g.latitudeDeg, g.longitudeDeg, lift, tmpV);
        tmpQ.setFromUnitVectors(Z_AXIS, fpA.copy(tmpV).normalize());
        mesh.setMatrixAt(n, tmpM.compose(tmpV, tmpQ, ONE));
      }
      if (colored.current[n] !== sat) {
        colored.current[n] = sat;
        dot.setColorAt(n, tmpColor.set(CATEGORY_COLORS[sat.record.category]));
        colorsChanged = true;
      }
      n++;
    });
    colored.current.length = n;
    for (const m of [halo, dot]) {
      m.count = n;
      m.instanceMatrix.needsUpdate = true;
    }
    if (colorsChanged && dot.instanceColor) dot.instanceColor.needsUpdate = true;
  });

  return (
    <>
      <primitive object={halo} />
      <primitive object={dot} />
    </>
  );
}

// ---------------------------------------------------------------------------
// Labels and click targets

/** A drawn satellite marker in panel pixels, for hit testing. */
export interface MarkerHit {
  noradId: number;
  x: number;
  y: number;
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

/**
 * Projects every drawn marker (selection included) to panel pixels once per
 * frame: positions the name labels (DOM elements owned by the panel) and
 * records click targets. Markers behind the globe get neither.
 */
export function MarkerOverlay({
  model,
  labels,
  hits,
}: {
  model: RefObject<TrackModel>;
  labels: RefObject<Map<number, HTMLElement>>;
  hits: RefObject<MarkerHit[]>;
}) {
  const camera = useThree((s) => s.camera);
  const size = useThree((s) => s.size);
  const p = useMemo(() => new Vector3(), []);

  useFrame(() => {
    const m = model.current;
    const out: MarkerHit[] = [];
    const seen = new Set<number>();
    for (const sat of m.satellites) {
      const s = sat.state;
      if (!s) continue;
      geoToVector(s.geodetic.latitudeDeg, s.geodetic.longitudeDeg, LIFT.marker, p);
      // In front of the horizon as seen from the camera: (camera - p) . p > 0.
      const facing = camera.position.dot(p) > p.lengthSq();
      if (!facing) continue;
      p.project(camera);
      const x = ((p.x + 1) / 2) * size.width;
      const y = ((1 - p.y) / 2) * size.height;
      out.push({ noradId: sat.record.noradId, x, y });
      const el = labels.current.get(sat.record.noradId);
      if (el) {
        seen.add(sat.record.noradId);
        const dx = sat === m.selected ? 11 : 7;
        el.style.transform = `translate(${(x + dx).toFixed(1)}px, ${y.toFixed(1)}px) translateY(-50%)`;
        el.style.visibility = 'visible';
      }
    }
    for (const [id, el] of labels.current) if (!seen.has(id)) el.style.visibility = 'hidden';
    hits.current = out;
  });
  return null;
}
