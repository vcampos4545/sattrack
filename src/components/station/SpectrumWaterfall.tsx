import { useCallback, useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react';
import type { SpectrumFrame } from '../../services/station/protocol';
import { subscribeSpectrum, useStationStore } from '../../stores/station-store';
import {
  autoRange,
  buildPalette,
  clampFreq,
  clampVfo,
  dbTicks,
  dbToY,
  dragCenter,
  formatMHz,
  frameView,
  freqToX,
  frequencyTicks,
  paintRow,
  resampleToColumns,
  smoothRange,
  snapToStep,
  xToFreq,
  type DbRange,
  type FreqView,
} from './spectrum-layout';

/** Waterfall rows kept for redraws (retune, resize, range change). */
const HISTORY_ROWS = 1200;
/** Auto range: redraw the whole waterfall only after the range moved this much, dB. */
const AUTO_REDRAW_DB = 3;
const DRAG_THRESHOLD_PX = 4;
const STALE_MS = 2500;

interface HistoryRow {
  view: FreqView;
  /** Columns over `view`, at the waterfall width when the row arrived. */
  columns: Float32Array;
}

const palette = buildPalette();
const DEFAULT_FREQ_RANGE: [number, number] = [24e6, 1766e6];

interface Hover {
  x: number;
  y: number;
  hz: number;
  db: number | null;
}

/**
 * Live spectrum (top) and waterfall (bottom) from the station's frames.
 *
 * Frames are drawn on canvases in a requestAnimationFrame loop; React only
 * renders the frame around them, the axis and the hover readout. Each
 * waterfall row is kept with the band it covered, so after a retune or resize
 * the history is redrawn where it belongs instead of smearing.
 *
 * Tuning: click to listen at a frequency (Shift+click to center it, or the
 * other way round with the "Click sets" toggle), drag sideways to pan, wheel
 * to step. The listening frequency is the amber marker, as wide as its filter.
 */
export function SpectrumWaterfall({ shownRange }: { shownRange: (r: DbRange) => void }) {
  const settings = useStationStore((s) => s.settings);
  const display = useStationStore((s) => s.display);
  const freqRange = useStationStore((s) => s.capabilities?.freqRangeHz ?? DEFAULT_FREQ_RANGE);
  const recording = useStationStore((s) => s.status?.recording ?? null);
  const hasAudio = useStationStore((s) => s.capabilities?.audio != null);
  const updateSettings = useStationStore((s) => s.updateSettings);

  const specRef = useRef<HTMLCanvasElement>(null);
  const wfRef = useRef<HTMLCanvasElement>(null);
  const boxRef = useRef<HTMLDivElement>(null);

  // Mutable drawing state, read by the animation loop.
  const latest = useRef<SpectrumFrame | null>(null);
  const lastFrameAt = useRef(0);
  const pendingRows = useRef<HistoryRow[]>([]);
  const history = useRef<HistoryRow[]>([]);
  const autoRef = useRef<DbRange | null>(null);
  const renderedRange = useRef<DbRange | null>(null);
  const fullRedraw = useRef(true);
  const dirty = useRef(true);
  const viewRef = useRef<FreqView | null>(null);
  const displayRef = useRef(display);

  const [previewCenter, setPreviewCenter] = useState<number | null>(null);
  const [hover, setHover] = useState<Hover | null>(null);
  const [stale, setStale] = useState(true);
  const [width, setWidth] = useState(0);

  const centerHz = previewCenter ?? settings?.centerFreqHz ?? null;
  const view: FreqView | null = centerHz !== null && settings ? frameView(centerHz, settings.sampleRateHz) : null;

  useEffect(() => {
    viewRef.current = view;
    fullRedraw.current = true;
    dirty.current = true;
  }, [view?.startHz, view?.spanHz]);

  useEffect(() => {
    displayRef.current = display;
    fullRedraw.current = true;
    dirty.current = true;
  }, [display]);

  // Frames in.
  useEffect(() => {
    return subscribeSpectrum((frame) => {
      latest.current = frame;
      lastFrameAt.current = performance.now();
      const wf = wfRef.current;
      const w = wf?.width ?? 0;
      if (w > 0) {
        const fv = frameView(frame.centerFreqHz, frame.sampleRateHz);
        pendingRows.current.push({ view: fv, columns: resampleToColumns(frame.db, fv, fv, new Float32Array(w)) });
        if (pendingRows.current.length > 8) fullRedraw.current = true;
      }
      const target = autoRange(frame.db);
      if (target) autoRef.current = smoothRange(autoRef.current, target);
      dirty.current = true;
    });
  }, []);

  // Canvas sizes follow the container.
  useEffect(() => {
    const box = boxRef.current;
    if (!box) return;
    const ro = new ResizeObserver(() => {
      const spec = specRef.current;
      const wf = wfRef.current;
      if (!spec || !wf) return;
      const dpr = window.devicePixelRatio || 1;
      spec.width = Math.max(1, Math.round(spec.clientWidth * dpr));
      spec.height = Math.max(1, Math.round(spec.clientHeight * dpr));
      // The waterfall is drawn at CSS resolution: one row per CSS pixel keeps
      // per-frame work small, and the browser scales it smoothly.
      wf.width = Math.max(1, Math.round(wf.clientWidth));
      wf.height = Math.max(1, Math.round(wf.clientHeight));
      setWidth(spec.clientWidth);
      fullRedraw.current = true;
      dirty.current = true;
    });
    ro.observe(box);
    return () => ro.disconnect();
  }, []);

  // The drawing loop.
  useEffect(() => {
    let raf = 0;
    let lastRangeReport = 0;
    const loop = (t: number) => {
      raf = requestAnimationFrame(loop);
      if (t - lastRangeReport > 500) {
        lastRangeReport = t;
        setStale(t - lastFrameAt.current > STALE_MS);
        const d = displayRef.current;
        shownRange(d.autoRange && autoRef.current ? autoRef.current : { min: d.dbMin, max: d.dbMax });
      }
      if (!dirty.current) return;
      dirty.current = false;
      const v = viewRef.current;
      const spec = specRef.current;
      const wf = wfRef.current;
      if (!v || !spec || !wf) return;
      const d = displayRef.current;
      const range = d.autoRange && autoRef.current ? autoRef.current : { min: d.dbMin, max: d.dbMax };
      const rr = renderedRange.current;
      if (!rr || Math.abs(rr.min - range.min) > (d.autoRange ? AUTO_REDRAW_DB : 0) || Math.abs(rr.max - range.max) > (d.autoRange ? AUTO_REDRAW_DB : 0)) {
        fullRedraw.current = true;
      }
      drawSpectrum(spec, latest.current, v, range);
      drawWaterfall(wf, v, range);
    };

    const drawWaterfall = (wf: HTMLCanvasElement, v: FreqView, range: DbRange) => {
      const ctx = wf.getContext('2d');
      if (!ctx) return;
      const w = wf.width;
      const h = wf.height;
      const rows = pendingRows.current;
      pendingRows.current = [];
      history.current.unshift(...rows.reverse());
      if (history.current.length > HISTORY_ROWS) history.current.length = HISTORY_ROWS;
      const cols = new Float32Array(w);
      if (fullRedraw.current) {
        fullRedraw.current = false;
        renderedRange.current = range;
        const img = ctx.createImageData(w, h);
        const px = new Uint32Array(img.data.buffer);
        px.fill(0xff000000);
        const n = Math.min(h, history.current.length);
        for (let y = 0; y < n; y++) {
          const row = history.current[y]!;
          resampleToColumns(row.columns, row.view, v, cols);
          paintRow(cols, px, y, w, palette, range.min, range.max);
        }
        ctx.putImageData(img, 0, 0);
        return;
      }
      if (rows.length === 0) return;
      const k = Math.min(rows.length, h);
      ctx.drawImage(wf, 0, 0, w, h - k, 0, k, w, h - k);
      const img = ctx.createImageData(w, k);
      const px = new Uint32Array(img.data.buffer);
      for (let y = 0; y < k; y++) {
        const row = history.current[y]!;
        resampleToColumns(row.columns, row.view, v, cols);
        paintRow(cols, px, y, w, palette, range.min, range.max);
      }
      ctx.putImageData(img, 0, 0);
    };

    raf = requestAnimationFrame(loop);
    return () => cancelAnimationFrame(raf);
  }, [shownRange]);

  // --- tuning by pointer and wheel ------------------------------------------

  const drag = useRef<{ x0: number; center0: number; moved: boolean; pointerId: number } | null>(null);
  const wheelTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const previewRef = useRef<number | null>(null);
  previewRef.current = previewCenter;

  const commit = useCallback(
    (hz: number) => {
      setPreviewCenter(hz);
      void updateSettings({ centerFreqHz: hz }).finally(() => setPreviewCenter((p) => (p === hz ? null : p)));
    },
    [updateSettings],
  );

  const hzAt = (clientX: number): number | null => {
    const box = boxRef.current;
    if (!box || !view) return null;
    const r = box.getBoundingClientRect();
    return xToFreq(clientX - r.left, view, r.width);
  };

  const onPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (!settings || e.button !== 0) return;
    drag.current = { x0: e.clientX, center0: centerHz ?? settings.centerFreqHz, moved: false, pointerId: e.pointerId };
    e.currentTarget.setPointerCapture(e.pointerId);
  };

  const onPointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    const box = boxRef.current;
    if (!box || !view) return;
    const r = box.getBoundingClientRect();
    const x = e.clientX - r.left;
    const y = e.clientY - r.top;
    const d = drag.current;
    if (d && d.pointerId === e.pointerId && settings) {
      const dx = e.clientX - d.x0;
      if (!d.moved && Math.abs(dx) >= DRAG_THRESHOLD_PX) d.moved = true;
      if (d.moved) {
        setPreviewCenter(clampFreq(dragCenter(d.center0, dx, settings.sampleRateHz, r.width), freqRange));
        setHover(null);
        return;
      }
    }
    const hz = xToFreq(x, view, r.width);
    const f = latest.current;
    let db: number | null = null;
    if (f) {
      const i = Math.floor((hz - (f.centerFreqHz - f.sampleRateHz / 2)) / (f.sampleRateHz / f.db.length));
      if (i >= 0 && i < f.db.length) db = f.db[i]!;
    }
    setHover({ x, y, hz, db });
  };

  const onPointerUp = (e: ReactPointerEvent<HTMLDivElement>) => {
    const d = drag.current;
    drag.current = null;
    if (!d || d.pointerId !== e.pointerId || !settings) return;
    if (d.moved) {
      const target = previewRef.current;
      if (target !== null) commit(clampFreq(snapToStep(target, display.tuneStepHz), freqRange));
    } else {
      const hz = hzAt(e.clientX);
      if (hz === null) return;
      const snapped = snapToStep(hz, display.tuneStepHz);
      if (hasAudio && (display.clickSets === 'listen') !== e.shiftKey) {
        void updateSettings({ vfoFreqHz: clampVfo(snapped, settings.centerFreqHz, settings.sampleRateHz, settings.demodBandwidthHz) });
      } else commit(clampFreq(snapped, freqRange));
    }
  };

  useEffect(() => {
    const box = boxRef.current;
    if (!box) return;
    let acc = 0;
    const onWheel = (e: WheelEvent) => {
      const s = useStationStore.getState();
      if (!s.settings || s.phase !== 'connected') return;
      e.preventDefault();
      acc += e.deltaY;
      const steps = Math.trunc(acc / 50);
      if (steps === 0) return;
      acc -= steps * 50;
      const step = s.display.tuneStepHz;
      const base = previewRef.current ?? s.settings.centerFreqHz;
      const range = s.capabilities?.freqRangeHz ?? DEFAULT_FREQ_RANGE;
      // Wheel down tunes down, like SDR++.
      const next = clampFreq(snapToStep(base, step) - steps * step, range);
      setPreviewCenter(next);
      previewRef.current = next;
      if (wheelTimer.current) clearTimeout(wheelTimer.current);
      wheelTimer.current = setTimeout(() => commit(next), 150);
    };
    box.addEventListener('wheel', onWheel, { passive: false });
    return () => {
      box.removeEventListener('wheel', onWheel);
      if (wheelTimer.current) clearTimeout(wheelTimer.current);
    };
  }, [commit]);

  const ticks = view && width > 0 ? frequencyTicks(view, width) : [];
  const centerX = view && settings && width > 0 ? freqToX(settings.centerFreqHz, view, width) : null;

  const vfo =
    hasAudio && view && settings && width > 0
      ? {
          left: freqToX(settings.vfoFreqHz - settings.demodBandwidthHz / 2, view, width),
          right: freqToX(settings.vfoFreqHz + settings.demodBandwidthHz / 2, view, width),
          x: freqToX(settings.vfoFreqHz, view, width),
        }
      : null;

  return (
    <div className="flex h-full min-h-0 flex-col bg-black">
      <div
        ref={boxRef}
        className="relative flex min-h-0 flex-1 cursor-crosshair touch-none overflow-hidden select-none flex-col"
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={() => {
          drag.current = null;
          setPreviewCenter(null);
        }}
        onPointerLeave={() => setHover(null)}
        role="application"
        aria-label={`Spectrum and waterfall. ${
          hasAudio ? (display.clickSets === 'listen' ? 'Click to listen, Shift+click to center' : 'Click to center, Shift+click to listen') : 'Click to tune'
        }, drag to pan, scroll to step.`}
        data-testid="spectrum-waterfall"
      >
        <canvas ref={specRef} className="block h-[38%] min-h-[120px] w-full" />
        <div className="relative h-5 shrink-0 border-y border-line bg-panel font-mono text-[10px] text-muted tabular">
          {ticks.map((t) => (
            <span key={t.hz} className="absolute top-0.5 -translate-x-1/2 whitespace-nowrap" style={{ left: t.x }}>
              {t.label}
            </span>
          ))}
        </div>
        <canvas ref={wfRef} className="block min-h-0 w-full flex-1" style={{ imageRendering: 'auto' }} />

        {centerX !== null && (
          <div className="pointer-events-none absolute top-0 bottom-0 w-px bg-accent/40" style={{ left: centerX }} aria-hidden />
        )}
        {vfo && settings && (
          <div className="pointer-events-none absolute inset-y-0" aria-hidden data-testid="vfo-marker" data-hz={settings.vfoFreqHz} style={{ left: vfo.left, width: Math.max(3, vfo.right - vfo.left) }}>
            <div className="absolute inset-0 border-x border-warn/60 bg-warn/15" />
            <div className="absolute inset-y-0 w-px bg-warn" style={{ left: vfo.x - vfo.left }} />
            <span className="absolute top-1 -translate-x-1/2 bg-panel/80 px-1 font-mono text-[9px] whitespace-nowrap text-warn" style={{ left: vfo.x - vfo.left }}>
              {settings.demodMode.toUpperCase()}
            </span>
          </div>
        )}
        {previewCenter !== null && view && width > 0 && (
          <div className="pointer-events-none absolute top-1 left-1/2 -translate-x-1/2 border border-accent bg-panel/90 px-1.5 py-0.5 font-mono text-[11px] text-accent tabular">
            {formatMHz(previewCenter, 4)} MHz
          </div>
        )}
        {hover && (
          <>
            <div className="pointer-events-none absolute top-0 bottom-0 w-px bg-white/40" style={{ left: hover.x }} aria-hidden />
            <div
              className="pointer-events-none absolute border border-line-strong bg-panel/90 px-1.5 py-0.5 font-mono text-[11px] text-ink tabular"
              style={{ left: Math.min(hover.x + 8, Math.max(0, width - 150)), top: Math.max(4, hover.y - 28) }}
            >
              {formatMHz(hover.hz, 4)} MHz{hover.db !== null && <span className="text-muted"> · {hover.db.toFixed(1)} dB</span>}
            </div>
          </>
        )}
        {recording && (
          <div className="pointer-events-none absolute top-1 left-1 flex items-center gap-1 border border-danger/60 bg-panel/90 px-1.5 py-0.5 font-mono text-[10px] text-danger">
            <span className="size-1.5 animate-pulse rounded-full bg-danger" aria-hidden /> REC
          </div>
        )}
        {stale && (
          <div className="pointer-events-none absolute inset-0 flex items-center justify-center">
            <span className="border border-line bg-panel/90 px-3 py-1.5 text-[12px] text-muted">Waiting for spectrum data…</span>
          </div>
        )}
      </div>
    </div>
  );
}

function drawSpectrum(canvas: HTMLCanvasElement, frame: SpectrumFrame | null, view: FreqView, range: DbRange) {
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  const w = canvas.width;
  const h = canvas.height;
  const dpr = window.devicePixelRatio || 1;
  ctx.fillStyle = '#05080f';
  ctx.fillRect(0, 0, w, h);

  // dB grid and labels.
  ctx.font = `${10 * dpr}px ui-monospace, Menlo, monospace`;
  ctx.textBaseline = 'middle';
  for (const v of dbTicks(range.min, range.max)) {
    const y = Math.round(dbToY(v, range.min, range.max, h)) + 0.5;
    ctx.strokeStyle = '#1a2436';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(0, y);
    ctx.lineTo(w, y);
    ctx.stroke();
    ctx.fillStyle = '#4c5a70';
    ctx.fillText(String(v), 4 * dpr, Math.min(h - 6 * dpr, Math.max(6 * dpr, y)));
  }
  // Frequency grid.
  for (const t of frequencyTicks(view, w, 90 * dpr)) {
    const x = Math.round(t.x) + 0.5;
    ctx.strokeStyle = '#111a29';
    ctx.beginPath();
    ctx.moveTo(x, 0);
    ctx.lineTo(x, h);
    ctx.stroke();
  }
  if (!frame) return;

  const cols = resampleToColumns(frame.db, frameView(frame.centerFreqHz, frame.sampleRateHz), view, new Float32Array(w));
  const grad = ctx.createLinearGradient(0, 0, 0, h);
  grad.addColorStop(0, 'rgba(76,194,255,0.35)');
  grad.addColorStop(1, 'rgba(76,194,255,0.02)');
  ctx.beginPath();
  let started = false;
  let firstX = 0;
  let lastX = 0;
  for (let x = 0; x < w; x++) {
    const v = cols[x]!;
    if (Number.isNaN(v)) continue;
    const y = Math.min(h, Math.max(0, dbToY(v, range.min, range.max, h)));
    if (!started) {
      ctx.moveTo(x, y);
      firstX = x;
      started = true;
    } else ctx.lineTo(x, y);
    lastX = x;
  }
  if (!started) return;
  ctx.strokeStyle = '#4cc2ff';
  ctx.lineWidth = Math.max(1, dpr);
  ctx.stroke();
  ctx.lineTo(lastX, h);
  ctx.lineTo(firstX, h);
  ctx.closePath();
  ctx.fillStyle = grad;
  ctx.fill();
}
