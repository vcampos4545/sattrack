import { Crosshair, Map as MapIcon } from 'lucide-react';
import { useEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react';
import { observerFootprintVisibility } from '../../core/orbit/footprint';
import { groundTrackHeadingDeg } from '../../core/orbit/ground-track';
import { useSelectedSatellite } from '../../hooks/use-selected-satellite';
import { useObserverStore } from '../../stores/observer-store';
import { selectSelectedSatellite, useSatelliteStore } from '../../stores/satellite-store';
import { useSettingsStore } from '../../stores/settings-store';
import { getSimTimeMs, useTimeStore } from '../../stores/time-store';
import type { ObserverLocation } from '../../types/observer';
import type { SatelliteRecord } from '../../types/satellite';
import { formatLatitude, formatLongitude, formatNumber } from '../../utils/format';
import { Panel } from '../layout/Panel';
import { drawBase, drawOverlay, GT_COLORS, hitTest, loadLand, type LandPaths, type MarkerHit } from './map-draw';
import { createMapModel, syncMapSatellites, updateMapSatellites, type MapModel } from './map-model';
import { clampView, mercatorY, panView, zoomViewAt, type MapView, type Viewport } from './mercator';

/** Choices for the predicted track length, orbital periods. */
const AHEAD_CHOICES = [1, 2, 3] as const;
/** Footprint mask slider range, degrees (the setting itself accepts 0-89). */
const MIN_EL_SLIDER_MAX = 60;
/** Most objects drawn at once with the "Tracked only" filter on. */
export const MAX_MAP_SATELLITES = 64;
/** A press that moves less than this (px) is a click, not a drag. */
const DRAG_THRESHOLD_PX = 4;

/**
 * Secondary view (spec section 5): a 2D Web Mercator map with the past and
 * predicted ground track, the coverage footprint for the configured minimum
 * elevation, the current sub-satellite point and the observer.
 *
 * Normally it shows the selected object. With the "Tracked only" filter on it
 * shows every visible Tracked-list object; the selected one is highlighted
 * and drives the readout. Click a marker to select it, drag to pan, scroll to
 * zoom. All positions come from core/orbit; this component only draws them.
 */
export function GroundTrackMap() {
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
    const list = visible.slice(0, MAX_MAP_SATELLITES);
    if (record && !list.includes(record)) list.push(record);
    return list;
  }, [trackedOnly, visible, record]);

  const model = useRef<MapModel>(createMapModel());
  const live = {
    shown,
    selectedId: record?.noradId ?? null,
    observer,
    minElevationDeg,
    aheadRevs,
    follow,
  };
  const liveRef = useRef(live);
  liveRef.current = live;

  return (
    <Panel
      title="Ground track & footprint"
      icon={MapIcon}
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
            title={follow ? 'Following the sub-satellite point (drag the map to stop)' : 'Follow the sub-satellite point'}
            className={`flex items-center gap-1 border px-1.5 py-0.5 text-[10px] uppercase tracking-[0.1em] hover:border-line-strong ${follow ? 'border-accent/50 text-accent' : 'border-line text-muted'}`}
          >
            <Crosshair className="size-3" aria-hidden />
            Follow
          </button>
        </>
      }
    >
      <MapCanvas model={model} liveRef={liveRef} onSelect={select} onDrag={() => setFollow(false)} />

      <Legend multi={shown.length > 1} />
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

interface LiveProps {
  shown: SatelliteRecord[];
  selectedId: number | null;
  observer: ObserverLocation;
  minElevationDeg: number;
  aheadRevs: number;
  follow: boolean;
}

/**
 * The two stacked canvases and the frame loop. Props are read through a ref
 * so the loop is started once and never re-subscribed.
 */
function MapCanvas({
  model,
  liveRef,
  onSelect,
  onDrag,
}: {
  model: RefObject<MapModel>;
  liveRef: RefObject<LiveProps>;
  onSelect: (noradId: number) => void;
  onDrag: () => void;
}) {
  const container = useRef<HTMLDivElement>(null);
  const baseCanvas = useRef<HTMLCanvasElement>(null);
  const overlayCanvas = useRef<HTMLCanvasElement>(null);
  const hits = useRef<MarkerHit[]>([]);
  const viewport = useRef<Viewport>({ width: 0, height: 0 });
  // Start over the observer; follow mode then moves to the satellite.
  const view = useRef<MapView>({
    centerLonDeg: liveRef.current.observer.longitudeDeg,
    centerY: mercatorY(liveRef.current.observer.latitudeDeg),
    zoom: 1,
  });
  const baseDirty = useRef(true);
  const drag = useRef<{ x: number; y: number; moved: boolean } | null>(null);
  const callbacks = useRef({ onSelect, onDrag });
  callbacks.current = { onSelect, onDrag };

  const setView = (next: MapView) => {
    const v = view.current;
    if (next.centerLonDeg === v.centerLonDeg && next.centerY === v.centerY && next.zoom === v.zoom) return;
    view.current = next;
    baseDirty.current = true;
  };

  // Size both canvases to the container at device resolution.
  useEffect(() => {
    const el = container.current;
    if (!el) return;
    const resize = () => {
      const width = el.clientWidth;
      const height = el.clientHeight;
      const dpr = Math.min(2, window.devicePixelRatio || 1);
      for (const c of [baseCanvas.current, overlayCanvas.current]) {
        if (!c) continue;
        c.width = Math.max(1, Math.round(width * dpr));
        c.height = Math.max(1, Math.round(height * dpr));
      }
      viewport.current = { width, height };
      view.current = clampView(view.current, viewport.current);
      baseDirty.current = true;
    };
    resize();
    const ro = new ResizeObserver(resize);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // Frame loop: propagate, follow, draw.
  useEffect(() => {
    let land: LandPaths | null = null;
    let alive = true;
    loadLand()
      .then((l) => {
        if (!alive) return;
        land = l;
        baseDirty.current = true;
      })
      .catch((err: unknown) => console.error('[ground-track] land outline failed to load', err));

    let raf = 0;
    let lastFrame = performance.now();
    const frame = (t: number) => {
      raf = requestAnimationFrame(frame);
      const dt = Math.min(0.1, (t - lastFrame) / 1000);
      lastFrame = t;
      const props = liveRef.current;
      const vp = viewport.current;
      const base = baseCanvas.current?.getContext('2d');
      const overlay = overlayCanvas.current?.getContext('2d');
      if (!base || !overlay || vp.width === 0 || vp.height === 0) return;
      const dpr = baseCanvas.current!.width / vp.width;

      const nowMs = getSimTimeMs();
      const time = useTimeStore.getState();
      syncMapSatellites(model.current, props.shown);
      updateMapSatellites(model.current, {
        nowMs,
        rate: time.paused ? 0 : time.rate,
        observer: props.observer,
        minElevationDeg: props.minElevationDeg,
        aheadRevs: props.aheadRevs,
        selectedId: props.selectedId,
      });

      // Follow: ease the view toward the selected sub-satellite point.
      const sel = props.follow ? model.current.satellites.find((s) => s.record.noradId === props.selectedId)?.state : null;
      if (sel && !drag.current) {
        const v = view.current;
        const k = 1 - Math.exp(-dt * 2.5);
        let dLon = sel.geodetic.longitudeDeg - v.centerLonDeg;
        dLon = ((((dLon + 180) % 360) + 360) % 360) - 180;
        const dY = mercatorY(sel.geodetic.latitudeDeg) - v.centerY;
        // Skip sub-pixel moves so the base map is not redrawn for nothing.
        const s = (Math.max(vp.width, vp.height) / (2 * Math.PI)) * v.zoom;
        if (Math.abs(dLon) * (Math.PI / 180) * s * k > 0.25 || Math.abs(dY) * s * k > 0.25) {
          setView(clampView({ ...v, centerLonDeg: v.centerLonDeg + dLon * k, centerY: v.centerY + dY * k }, vp));
        }
      }

      if (baseDirty.current) {
        baseDirty.current = false;
        drawBase(base, view.current, vp, dpr, land);
      }
      hits.current = drawOverlay(overlay, view.current, vp, dpr, {
        model: model.current,
        selectedId: props.selectedId,
        observer: props.observer,
        nowMs,
        clockS: t / 1000,
        labels: model.current.satellites.length > 1,
      });
    };
    raf = requestAnimationFrame(frame);
    return () => {
      alive = false;
      cancelAnimationFrame(raf);
    };
  }, [model, liveRef]);

  // Wheel zoom needs a non-passive listener to stop the page from scrolling.
  useEffect(() => {
    const el = container.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const vp = viewport.current;
      const rect = el.getBoundingClientRect();
      // While following, zoom about the center (the followed point); otherwise about the cursor.
      const following = liveRef.current.follow && liveRef.current.selectedId !== null;
      const x = following ? vp.width / 2 : e.clientX - rect.left;
      const y = following ? vp.height / 2 : e.clientY - rect.top;
      const delta = e.deltaMode === 1 ? e.deltaY * 16 : e.deltaY;
      setView(zoomViewAt(view.current, vp, x, y, Math.exp(-delta * 0.0015)));
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, [liveRef]);

  const local = (e: React.PointerEvent) => {
    const rect = container.current!.getBoundingClientRect();
    return { x: e.clientX - rect.left, y: e.clientY - rect.top };
  };

  return (
    <div
      ref={container}
      className="absolute inset-0 cursor-grab touch-none select-none"
      onPointerDown={(e) => {
        if (e.button !== 0) return;
        e.currentTarget.setPointerCapture(e.pointerId);
        drag.current = { ...local(e), moved: false };
      }}
      onPointerMove={(e) => {
        const p = local(e);
        const d = drag.current;
        if (!d) {
          e.currentTarget.style.cursor = hitTest(hits.current, p.x, p.y) !== null ? 'pointer' : '';
          return;
        }
        if (!d.moved && Math.hypot(p.x - d.x, p.y - d.y) < DRAG_THRESHOLD_PX) return;
        if (!d.moved) {
          d.moved = true;
          // A drag means the user wants to look around: stop following.
          callbacks.current.onDrag();
        }
        e.currentTarget.style.cursor = 'grabbing';
        setView(panView(view.current, viewport.current, p.x - d.x, p.y - d.y));
        d.x = p.x;
        d.y = p.y;
      }}
      onPointerUp={(e) => {
        const d = drag.current;
        drag.current = null;
        e.currentTarget.style.cursor = '';
        if (d && !d.moved) {
          const p = local(e);
          const id = hitTest(hits.current, p.x, p.y);
          if (id !== null) callbacks.current.onSelect(id);
        }
      }}
      onPointerCancel={() => {
        drag.current = null;
      }}
    >
      <canvas ref={baseCanvas} className="absolute inset-0 h-full w-full" />
      <canvas
        ref={overlayCanvas}
        className="absolute inset-0 h-full w-full"
        role="img"
        aria-label="Ground track map, Mercator projection"
      />
    </div>
  );
}

function Readout({
  model,
  observer,
  minElevationDeg,
}: {
  model: RefObject<MapModel>;
  observer: ObserverLocation;
  minElevationDeg: number;
}) {
  // Text refreshes at 2 Hz from its own propagation; the map runs per frame.
  const { record, state, error } = useSelectedSatellite(2);
  if (error || !state) {
    return (
      <div className="pointer-events-none absolute inset-x-0 bottom-3 text-center text-[12px] text-danger">
        {error ?? 'No position available.'}
      </div>
    );
  }
  const heading = groundTrackHeadingDeg(state);
  const vis = observerFootprintVisibility(state.ecef.positionKm, observer, minElevationDeg);
  // The footprint is recomputed by the frame loop; its radius changes only with altitude and mask.
  const fp = model.current.satellites.find((s) => s.record.noradId === record?.noradId)?.footprint;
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
    <ul className="pointer-events-none absolute top-2 left-2 flex flex-col gap-0.5 border border-line/60 bg-base/60 px-1.5 py-1 text-[10px] uppercase tracking-[0.1em] text-muted backdrop-blur-sm">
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
