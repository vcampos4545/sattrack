import { OrbitControls } from '@react-three/drei';
import { Canvas, useFrame } from '@react-three/fiber';
import { Crosshair, Globe } from 'lucide-react';
import { useMemo, useRef, useState, type ReactNode, type RefObject } from 'react';
import { observerFootprintVisibility } from '../../core/orbit/footprint';
import { groundTrackHeadingDeg } from '../../core/orbit/ground-track';
import { useSelectedSatellite } from '../../hooks/use-selected-satellite';
import { useObserverStore } from '../../stores/observer-store';
import { selectSelectedSatellite, useSatelliteStore } from '../../stores/satellite-store';
import { useSettingsStore } from '../../stores/settings-store';
import { getSimTimeMs, useTimeStore } from '../../stores/time-store';
import type { ObserverLocation } from '../../types/observer';
import type { SatelliteRecord } from '../../types/satellite';
import { CATEGORY_COLORS } from '../../utils/category-colors';
import { formatLatitude, formatLongitude, formatNumber } from '../../utils/format';
import { Panel } from '../layout/Panel';
import { WebGLGuard } from '../layout/WebGLGuard';
import { GroundTrackPath } from './GroundTrackPath';
import { SatelliteFootprint } from './SatelliteFootprint';
import { geoToVector, GT_COLORS } from './scene-geometry';
import { CameraFollow, GlobeSurface, ObserverMarker, SubSatelliteMarker } from './scene-objects';
import { hitTest, MarkerOverlay, OtherFootprints, OtherMarkers, OtherTracks, type MarkerHit } from './tracked-layers';
import { createTrackModel, MAX_TRACKED_SATELLITES, syncTrackedSatellites, updateTrackedSatellites, type TrackModel } from './track-model';

/** Choices for the predicted track length, orbital periods. */
const AHEAD_CHOICES = [1, 2, 3] as const;
const CAMERA_DISTANCE = 3.6;
/** Footprint mask slider range, degrees (the setting itself accepts 0-89). */
const MIN_EL_SLIDER_MAX = 60;
/** A press that moves less than this (px) is a click, not a drag. */
const DRAG_THRESHOLD_PX = 4;

/**
 * Secondary 3D globe (spec section 5): past and predicted ground track, the
 * coverage footprint for the configured minimum elevation, the current
 * sub-satellite point and the observer.
 *
 * Normally it shows the selected object. With the "Tracked only" filter on it
 * shows every visible Tracked-list object (up to MAX_TRACKED_SATELLITES) in
 * its category color; the selected one keeps its own colors, is drawn on top
 * and drives the readout. Click a marker to select that object.
 *
 * Earth-fixed view: the globe does not rotate with time because ground-track
 * points are already Earth-fixed. All positions come from core/orbit (through
 * track-model.ts); this component only draws them.
 */
export function GroundTrackGlobe() {
  const record = useSatelliteStore(selectSelectedSatellite);
  const trackedOnly = useSatelliteStore((s) => s.trackedOnly);
  const visible = useSatelliteStore((s) => s.visible);
  const select = useSatelliteStore((s) => s.select);
  const observer = useObserverStore((s) => s.location);
  const minElevationDeg = useSettingsStore((s) => s.footprintMinElevationDeg);
  // Track length is a persisted preference; follow mode is per session (a drag turns it off).
  const aheadRevs = useSettingsStore((s) => s.groundTrackAheadRevs);
  const updateSettings = useSettingsStore((s) => s.update);
  const setAheadRevs = (v: number) => updateSettings({ groundTrackAheadRevs: v });
  const [follow, setFollow] = useState(true);

  const shown = useMemo((): SatelliteRecord[] => {
    if (!trackedOnly) return record ? [record] : [];
    const list = visible.slice(0, MAX_TRACKED_SATELLITES);
    if (record && !list.includes(record)) list.push(record);
    return list;
  }, [trackedOnly, visible, record]);
  const multi = shown.length > 1;

  const model = useRef<TrackModel>(createTrackModel());
  const labels = useRef(new Map<number, HTMLElement>());
  const hits = useRef<MarkerHit[]>([]);
  const press = useRef<{ x: number; y: number; dragged: boolean } | null>(null);

  // Start looking at the observer; follow mode then swings to the satellite.
  const [initialCamera] = useState(() => geoToVector(observer.latitudeDeg, observer.longitudeDeg, CAMERA_DISTANCE).toArray());

  const local = (e: React.PointerEvent) => {
    const rect = e.currentTarget.getBoundingClientRect();
    return { x: e.clientX - rect.left, y: e.clientY - rect.top };
  };

  return (
    <Panel
      title="Ground track & footprint"
      icon={Globe}
      className="h-full"
      bodyClassName="relative"
      actions={
        <>
          <MinElevationControl />
          <Segmented label="Ahead" value={aheadRevs} options={AHEAD_CHOICES} suffix="rev" onChange={setAheadRevs} />
          <button
            type="button"
            onClick={() => setFollow(!follow)}
            aria-pressed={follow}
            title={follow ? 'Following the sub-satellite point (drag the globe to stop)' : 'Follow the sub-satellite point'}
            className={`flex items-center gap-1 border px-1.5 py-0.5 text-[10px] uppercase tracking-[0.1em] hover:border-line-strong ${follow ? 'border-accent/50 text-accent' : 'border-line text-muted'}`}
          >
            <Crosshair className="size-3" aria-hidden />
            Follow
          </button>
        </>
      }
    >
      <div
        className="absolute inset-0"
        onPointerDown={(e) => {
          if (e.button === 0) press.current = { ...local(e), dragged: false };
        }}
        onPointerMove={(e) => {
          const p = local(e);
          const d = press.current;
          if (e.buttons === 0 || !d) {
            e.currentTarget.style.cursor = hitTest(hits.current, p.x, p.y) !== null ? 'pointer' : '';
            return;
          }
          if (!d.dragged && Math.hypot(p.x - d.x, p.y - d.y) >= DRAG_THRESHOLD_PX) {
            d.dragged = true;
            // A drag means the user wants to look around: stop following.
            if (follow) setFollow(false);
          }
        }}
        onPointerUp={(e) => {
          const d = press.current;
          press.current = null;
          if (!d || d.dragged) return;
          const p = local(e);
          const id = hitTest(hits.current, p.x, p.y);
          if (id !== null) select(id);
        }}
        onPointerCancel={() => {
          press.current = null;
        }}
      >
        <WebGLGuard view="Ground track globe">
          {(webgl) => (
        /* `flat`: no tone mapping, so map and overlay colors match the CSS design tokens exactly. */
        <Canvas
          flat
          camera={{ position: initialCamera, fov: 35, near: 0.01, far: 100 }}
          dpr={[1, 2]}
          gl={{ antialias: true }}
          onCreated={webgl.onCreated}
        >
          <GroundTrackScene
            model={model}
            shown={shown}
            selectedId={record?.noradId ?? null}
            aheadRevs={aheadRevs}
            observer={observer}
            minElevationDeg={minElevationDeg}
            follow={follow}
            markerColor={record ? CATEGORY_COLORS[record.category] : GT_COLORS.subPoint}
            labels={labels}
            hits={hits}
          />
          <OrbitControls enablePan={false} enableDamping dampingFactor={0.12} rotateSpeed={0.5} minDistance={1.35} maxDistance={8} />
        </Canvas>
          )}
        </WebGLGuard>
        {multi && <Labels shown={shown} selectedId={record?.noradId ?? null} labels={labels} />}
      </div>

      <Legend multi={multi} />
      {record ? (
        <Readout model={model} observer={observer} minElevationDeg={minElevationDeg} />
      ) : (
        shown.length === 0 && (
          <div className="pointer-events-none absolute inset-x-0 bottom-3 text-center text-[12px] text-muted">
            Select an object to show its ground track and footprint.
          </div>
        )
      )}
    </Panel>
  );
}

interface SceneProps {
  model: RefObject<TrackModel>;
  shown: readonly SatelliteRecord[];
  selectedId: number | null;
  aheadRevs: number;
  observer: ObserverLocation;
  minElevationDeg: number;
  follow: boolean;
  markerColor: string;
  labels: RefObject<Map<number, HTMLElement>>;
  hits: RefObject<MarkerHit[]>;
}

function GroundTrackScene({ model, shown, selectedId, aheadRevs, observer, minElevationDeg, follow, markerColor, labels, hits }: SceneProps) {
  // Runs before the other frame callbacks (priority -1) so every layer sees the same instant.
  useFrame(() => {
    const time = useTimeStore.getState();
    syncTrackedSatellites(model.current, shown);
    updateTrackedSatellites(model.current, {
      nowMs: getSimTimeMs(),
      rate: time.paused ? 0 : time.rate,
      observer,
      minElevationDeg,
      aheadRevs,
      selectedId,
    });
  }, -1);
  return (
    <>
      <GlobeSurface />
      <OtherFootprints model={model} />
      <OtherTracks model={model} />
      <SatelliteFootprint model={model} />
      <GroundTrackPath model={model} />
      <ObserverMarker observer={observer} model={model} />
      <OtherMarkers model={model} />
      <SubSatelliteMarker model={model} color={markerColor} />
      <MarkerOverlay model={model} labels={labels} hits={hits} />
      <CameraFollow model={model} enabled={follow} />
    </>
  );
}

/** Name labels next to the markers; `MarkerOverlay` positions them every frame. */
function Labels({
  shown,
  selectedId,
  labels,
}: {
  shown: readonly SatelliteRecord[];
  selectedId: number | null;
  labels: RefObject<Map<number, HTMLElement>>;
}) {
  return (
    <div className="pointer-events-none absolute inset-0 overflow-hidden" aria-hidden>
      {shown.map((r) => {
        const selected = r.noradId === selectedId;
        return (
          <span
            key={r.noradId}
            ref={(el) => {
              if (el) labels.current.set(r.noradId, el);
              else labels.current.delete(r.noradId);
            }}
            className={`absolute top-0 left-0 font-mono text-[10px] leading-none whitespace-nowrap ${selected ? 'font-semibold' : 'font-medium'}`}
            style={{
              visibility: 'hidden',
              color: selected ? GT_COLORS.label : CATEGORY_COLORS[r.category],
              textShadow: `0 0 2px ${GT_COLORS.halo}, 0 0 2px ${GT_COLORS.halo}, 0 0 3px ${GT_COLORS.halo}`,
            }}
          >
            {r.name}
          </span>
        );
      })}
    </div>
  );
}

function Readout({
  model,
  observer,
  minElevationDeg,
}: {
  model: RefObject<TrackModel>;
  observer: ObserverLocation;
  minElevationDeg: number;
}) {
  // Text refreshes at 2 Hz from its own propagation; the 3D scene runs per frame.
  const { state, error } = useSelectedSatellite(2);
  if (error || !state) {
    return (
      <div className="pointer-events-none absolute inset-x-0 bottom-3 text-center text-[12px] text-danger">
        {error ?? 'No position available.'}
      </div>
    );
  }
  const heading = groundTrackHeadingDeg(state);
  const vis = observerFootprintVisibility(state.ecef.positionKm, observer, minElevationDeg);
  // The footprint is recomputed by the scene; its radius changes only with altitude and mask.
  const fp = model.current.selected?.footprint;
  return (
    <>
      <dl className="pointer-events-none absolute bottom-2 left-2 grid grid-cols-[auto_auto] gap-x-3 gap-y-0.5 border border-line bg-base/80 px-2.5 py-1.5 font-mono text-[11px] tabular backdrop-blur-sm">
        <dt className="text-faint">SSP</dt>
        <dd>
          {formatLatitude(state.geodetic.latitudeDeg, 2)} {formatLongitude(state.geodetic.longitudeDeg, 2)}
        </dd>
        <dt className="text-faint">ALT</dt>
        <dd>
          {formatNumber(state.geodetic.altitudeKm, 1)} km <span className="text-faint">HDG</span> {heading.toFixed(0).padStart(3, '0')}°
        </dd>
        <dt className="text-faint">FOOTPRINT</dt>
        <dd>{fp ? `r ${formatNumber(fp.groundRadiusKm, 0)} km @ ${fp.minElevationDeg.toFixed(0)}°` : 'n/a'}</dd>
        <dt className="text-faint">OBSERVER</dt>
        <dd className={vis.inside ? 'text-ok' : 'text-muted'}>
          el {vis.elevationDeg.toFixed(1)}° {vis.inside ? '· in footprint' : '· outside'}
        </dd>
      </dl>
      {vis.inside && (
        <div className="pointer-events-none absolute top-2 right-2 flex items-center gap-1.5 border border-ok/40 bg-ok/10 px-2 py-0.5 text-[10px] font-medium uppercase tracking-[0.12em] text-ok">
          <span className="size-1.5 animate-pulse rounded-full bg-ok" />
          Observer in footprint
        </div>
      )}
    </>
  );
}

function Legend({ multi }: { multi: boolean }) {
  const item = (swatch: ReactNode, label: string) => (
    <li className="flex items-center gap-1.5">
      {swatch}
      {label}
    </li>
  );
  const bar = (color: string) => <span className="inline-block h-0.5 w-3" style={{ background: color }} />;
  return (
    <ul className="pointer-events-none absolute top-2 left-2 flex flex-col gap-0.5 text-[10px] uppercase tracking-[0.1em] text-muted">
      {item(bar(GT_COLORS.past), 'Past')}
      {item(bar(GT_COLORS.future), 'Predicted')}
      {item(<span className="inline-block size-2.5 rounded-full border" style={{ borderColor: GT_COLORS.footprint }} />, 'Footprint')}
      {item(<span className="inline-block size-2 rotate-45" style={{ background: GT_COLORS.observer }} />, 'Observer')}
      {multi && item(<span className="inline-block size-2 rounded-full bg-muted" />, 'Tracked (click to select)')}
    </ul>
  );
}

function MinElevationControl() {
  const value = useSettingsStore((s) => s.footprintMinElevationDeg);
  const update = useSettingsStore((s) => s.update);
  return (
    <label className="flex items-center gap-1.5 text-[10px] uppercase tracking-[0.1em] text-muted" title="Minimum ground elevation angle for the coverage footprint">
      Min el
      <input
        type="range"
        min={0}
        max={MIN_EL_SLIDER_MAX}
        step={1}
        value={Math.min(value, MIN_EL_SLIDER_MAX)}
        onChange={(e) => update({ footprintMinElevationDeg: Number(e.target.value) })}
        className="h-1 w-16 accent-[var(--color-accent)]"
        aria-label="Footprint minimum elevation, degrees"
      />
      <span className="w-6 text-right font-mono text-ink tabular">{value.toFixed(0)}°</span>
    </label>
  );
}

function Segmented<T extends number>({
  label,
  value,
  options,
  suffix,
  onChange,
}: {
  label: string;
  value: T;
  options: readonly T[];
  suffix: string;
  onChange: (v: T) => void;
}) {
  return (
    <div className="flex items-center gap-1.5 text-[10px] uppercase tracking-[0.1em] text-muted" role="group" aria-label={`${label} (${suffix})`}>
      {label}
      <div className="flex border border-line">
        {options.map((o) => (
          <button
            key={o}
            type="button"
            onClick={() => onChange(o)}
            aria-pressed={o === value}
            className={`px-1.5 font-mono text-[10px] ${o === value ? 'bg-panel-raised text-ink' : 'text-muted hover:text-ink'}`}
          >
            {o}
          </button>
        ))}
      </div>
      <span className="lowercase">{suffix}</span>
    </div>
  );
}

