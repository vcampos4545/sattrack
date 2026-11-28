import { ChartGantt } from 'lucide-react';
import { useLayoutEffect, useRef, useState, type CSSProperties } from 'react';
import { usePassPredictions } from '../../hooks/use-pass-predictions';
import { useSimTimeMs } from '../../hooks/use-sim-time';
import { useSatelliteStore } from '../../stores/satellite-store';
import { useSettingsStore } from '../../stores/settings-store';
import type { Pass } from '../../types/passes';
import type { SatelliteRecord } from '../../types/satellite';
import { CATEGORY_COLORS } from '../../utils/category-colors';
import { Panel } from '../layout/Panel';
import { formatAzimuth, formatLocalDay, formatLocalTime, formatPassDuration, localZoneName } from './pass-format';
import {
  blockGeometry,
  elevationBand,
  hourTicks,
  tickStepHours,
  timelineRows,
  timelineWindow,
  timeToX,
  type TimelineRow,
  type TimelineWindow,
} from './timeline-layout';

const ROW_H = 24;
const AXIS_H = 28;
/** Visible span choices, hours. 0 fits the whole search window. */
const SPAN_CHOICES = [6, 12, 24, 0];

const BAND_CLASS: Record<ReturnType<typeof elevationBand>, string> = {
  high: 'bg-accent',
  mid: 'bg-accent/60',
  low: 'bg-accent/30',
};

interface Hover {
  pass: Pass;
  name: string;
  left: number;
  top: number;
}

function rowNote(row: TimelineRow): string | null {
  switch (row.status) {
    case 'pending':
      return 'Searching…';
    case 'failed':
      return 'Could not be predicted';
    case 'never-above-mask':
      return 'Never above the mask';
    case 'always-above-mask':
      return 'Always above the mask';
    default:
      return row.passes.length === 0 ? 'No pass in the window' : null;
  }
}

function TimelineTrack({
  row,
  win,
  width,
  selectedPassId,
  name,
  labelLeftPx,
  onPick,
  onHover,
}: {
  row: TimelineRow;
  win: TimelineWindow;
  width: number;
  selectedPassId: string | null;
  name: string;
  /** Width of the sticky label column, so the row note stays beside it when scrolled. */
  labelLeftPx: number;
  onPick: (pass: Pass) => void;
  onHover: (h: Hover | null) => void;
}) {
  const note = rowNote(row);
  const unsearchedX = row.searchedUntilMs !== null && row.searchedUntilMs < win.endMs ? timeToX(row.searchedUntilMs, win, width) : null;
  const show = (pass: Pass, el: HTMLElement) => {
    const r = el.getBoundingClientRect();
    onHover({ pass, name, left: r.left + r.width / 2, top: r.top });
  };
  return (
    <div className="relative" style={{ width, height: ROW_H }}>
      {row.status === 'always-above-mask' && (
        <div className="absolute inset-y-1.5 left-0 right-0 bg-accent/15" title="Above the mask for the whole search" />
      )}
      {unsearchedX !== null && row.status === 'ok' && (
        <div
          className="timeline-unsearched absolute inset-y-0 right-0"
          style={{ left: Math.max(0, unsearchedX) }}
          title={`Not searched after ${formatLocalDay(row.searchedUntilMs!)} ${formatLocalTime(row.searchedUntilMs!)}: each search stops after the pass count in Pass search settings`}
        />
      )}
      {note && (
        <span className="pointer-events-none sticky inline-block px-2 text-[11px] leading-6 text-faint" style={{ left: labelLeftPx }}>
          {note}
        </span>
      )}
      {row.passes.map((p) => {
        const g = blockGeometry(p.aosMs, p.losMs, win, width);
        if (!g) return null;
        const selected = p.id === selectedPassId;
        return (
          <button
            key={p.id}
            type="button"
            data-testid="timeline-pass"
            aria-label={`${name} pass, AOS ${formatLocalTime(p.aosMs)}, LOS ${formatLocalTime(p.losMs)}, max elevation ${p.maxElevationDeg.toFixed(1)}°`}
            aria-pressed={selected}
            onClick={() => onPick(p)}
            onMouseEnter={(e) => show(p, e.currentTarget)}
            onMouseLeave={() => onHover(null)}
            onFocus={(e) => show(p, e.currentTarget)}
            onBlur={() => onHover(null)}
            className={`absolute top-1 bottom-1 rounded-[2px] outline-none hover:brightness-125 focus-visible:ring-1 focus-visible:ring-ink ${BAND_CLASS[elevationBand(p.maxElevationDeg)]} ${
              selected ? 'ring-1 ring-ink' : ''
            }`}
            style={{ left: g.x, width: g.width }}
          />
        );
      })}
    </div>
  );
}

function Tooltip({ hover, zone }: { hover: Hover; zone: string }) {
  const { pass } = hover;
  const style: CSSProperties = { left: hover.left, top: hover.top - 6 };
  return (
    <div
      role="tooltip"
      data-testid="timeline-tooltip"
      className="pointer-events-none fixed z-50 -translate-x-1/2 -translate-y-full border border-line-strong bg-panel-raised px-2.5 py-1.5 font-mono text-[11px] tabular whitespace-nowrap shadow-2xl shadow-black/50"
      style={style}
    >
      <div className="mb-0.5 font-sans text-[12px] text-ink">{hover.name}</div>
      <div className="text-muted">{formatLocalDay(pass.aosMs)}</div>
      <div>
        <span className="text-muted">AOS </span>
        {formatLocalTime(pass.aosMs)} <span className="text-faint">{formatAzimuth(pass.aosAzimuthDeg)}</span>
      </div>
      <div>
        <span className="text-muted">LOS </span>
        {formatLocalTime(pass.losMs)} <span className="text-faint">{formatAzimuth(pass.losAzimuthDeg)}</span>
      </div>
      <div>
        <span className="text-muted">Max </span>
        {pass.maxElevationDeg.toFixed(1)}° <span className="text-faint">at {formatLocalTime(pass.maxElevationMs)}</span>
      </div>
      <div className="text-faint">
        {formatPassDuration(pass.durationS)} · {zone}
      </div>
    </div>
  );
}

/**
 * Pass timeline of the Tracked list, shown while "Tracked only" is on: one
 * row per Tracked-list satellite, one block per pass from AOS to LOS on a
 * shared local-time axis, and a "now" line that follows the simulation
 * clock. It reads the same per-satellite results as the combined schedule in
 * `UpcomingPasses.tsx` (no search of its own). Clicking a block selects that
 * satellite and pass, like clicking a row of the schedule.
 */
export function PassTimeline() {
  const { results, failures } = usePassPredictions();
  const trackedRecords = useSatelliteStore((s) => s.trackedRecords);
  const selectedPassId = useSatelliteStore((s) => s.selectedPassId);
  const searchDays = useSettingsStore((s) => s.passSearchDays);
  const nowMs = useSimTimeMs(2);
  const [spanH, setSpanH] = useState(24);
  const [hover, setHover] = useState<Hover | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const [viewportW, setViewportW] = useState(0);

  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const measure = () => setViewportW(el.clientWidth);
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // The tooltip is fixed-positioned, so drop it when the timeline scrolls.
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const clear = () => setHover(null);
    el.addEventListener('scroll', clear, { passive: true });
    window.addEventListener('scroll', clear, { passive: true });
    return () => {
      el.removeEventListener('scroll', clear);
      window.removeEventListener('scroll', clear);
    };
  }, []);

  const narrow = viewportW > 0 && viewportW < 560;
  const labelW = narrow ? 112 : 180;
  const win = timelineWindow(nowMs, searchDays);
  const windowH = (win.endMs - win.startMs) / 3_600_000;
  const visibleTrackW = Math.max(120, viewportW - labelW);
  const trackW = spanH > 0 && spanH < windowH ? Math.round((visibleTrackW * windowH) / spanH) : visibleTrackW;
  const ticks = hourTicks(win, tickStepHours(win, trackW));
  const nowX = timeToX(nowMs, win, trackW);
  const zone = localZoneName(nowMs);

  const byId = new Map<number, SatelliteRecord>(trackedRecords.map((r) => [r.noradId, r]));
  const rows = timelineRows(
    trackedRecords.map((r) => r.noradId),
    results,
    failures,
  );
  const nameOf = (id: number) => byId.get(id)?.name ?? `NORAD ${id}`;
  const pick = (p: Pass) => {
    const { selectPass, selectSatellitePass } = useSatelliteStore.getState();
    if (p.id === selectedPassId) selectPass(null);
    else selectSatellitePass(p.noradId, p.id);
  };

  const actions = (
    <>
      <span className="hidden items-center gap-2 text-[11px] text-faint sm:flex" aria-hidden>
        Max el
        <span className="inline-block h-2 w-3 bg-accent/30" /> &lt;30°
        <span className="inline-block h-2 w-3 bg-accent/60" /> 30–60°
        <span className="inline-block h-2 w-3 bg-accent" /> ≥60°
      </span>
      <label className="flex items-center gap-1 text-[11px] text-muted">
        Show
        <select
          id="timeline-span"
          value={spanH}
          onChange={(e) => setSpanH(Number(e.target.value))}
          className="border border-line bg-panel px-1 py-0.5 font-mono text-[11px]"
          aria-label="Visible time span"
        >
          {SPAN_CHOICES.map((h) => (
            <option key={h} value={h}>
              {h === 0 ? `All ${searchDays} d` : `${h} h`}
            </option>
          ))}
        </select>
      </label>
    </>
  );

  return (
    <Panel title="Pass timeline · Tracked list" icon={ChartGantt} actions={actions} className="h-full">
      {/* Always rendered, so its width is measured even while the list is empty. */}
      <div ref={scrollRef} className="max-h-[420px] overflow-auto" data-testid="pass-timeline">
        {trackedRecords.length === 0 ? (
          <div className="flex h-full items-center justify-center px-6 py-8 text-center text-muted">
            The Tracked list is empty. Star objects to see their passes on a timeline.
          </div>
        ) : (
          <div className="relative" style={{ width: labelW + trackW }}>
            {/* Time axis */}
            <div className="sticky top-0 z-30 flex border-b border-line bg-panel" style={{ height: AXIS_H }}>
              <div
                className="sticky left-0 z-10 flex shrink-0 items-end border-r border-line bg-panel px-3 pb-1 text-[10px] uppercase tracking-[0.12em] text-faint"
                style={{ width: labelW }}
              >
                Satellite
              </div>
              <div className="relative" style={{ width: trackW }}>
                {ticks.map((t) => (
                  <div
                    key={t.ms}
                    className="absolute bottom-0 flex h-full flex-col justify-end border-l border-line pl-1 pb-1 font-mono text-[10px] leading-none tabular"
                    style={{ left: timeToX(t.ms, win, trackW) }}
                  >
                    {t.dayStart && <span className="mb-0.5 font-sans text-ink">{formatLocalDay(t.ms)}</span>}
                    <span className={t.dayStart ? 'text-ink' : 'text-muted'}>{String(t.hour).padStart(2, '0')}:00</span>
                  </div>
                ))}
                <div
                  className="absolute top-0 -translate-x-1/2 bg-danger px-1 font-mono text-[9px] leading-[12px]"
                  style={{ left: nowX, color: 'var(--color-base)' }}
                  data-testid="timeline-now-label"
                >
                  {formatLocalTime(nowMs).slice(0, 5)}
                </div>
              </div>
            </div>

            {/* Rows */}
            {rows.map((row) => {
              const rec = byId.get(row.noradId);
              return (
                <div key={row.noradId} className="flex border-b border-line/60" data-testid="timeline-row">
                  <div
                    className="sticky left-0 z-20 flex shrink-0 items-center gap-1.5 border-r border-line bg-panel px-3 text-[12px]"
                    style={{ width: labelW, height: ROW_H }}
                    title={rec ? `${rec.name} · NORAD ${rec.noradId}` : undefined}
                  >
                    <span
                      className="inline-block size-2 shrink-0"
                      style={{ background: rec ? CATEGORY_COLORS[rec.category] : 'transparent' }}
                      aria-hidden
                    />
                    <span className="truncate">{nameOf(row.noradId)}</span>
                  </div>
                  <div className="relative">
                    {/* Hour grid */}
                    {ticks.map((t) => (
                      <div
                        key={t.ms}
                        className={`pointer-events-none absolute inset-y-0 border-l ${t.dayStart ? 'border-line-strong' : 'border-line/50'}`}
                        style={{ left: timeToX(t.ms, win, trackW) }}
                      />
                    ))}
                    <TimelineTrack
                      row={row}
                      win={win}
                      width={trackW}
                      selectedPassId={selectedPassId}
                      name={nameOf(row.noradId)}
                      labelLeftPx={labelW}
                      onPick={pick}
                      onHover={setHover}
                    />
                  </div>
                </div>
              );
            })}

            {/* Now marker, under the sticky labels and axis */}
            <div
              className="pointer-events-none absolute bottom-0 z-10 w-0.5 -translate-x-1/2 bg-danger"
              style={{ left: labelW + nowX, top: AXIS_H }}
              data-testid="timeline-now"
            />
          </div>
        )}
      </div>
      {hover && <Tooltip hover={hover} zone={zone} />}
    </Panel>
  );
}
