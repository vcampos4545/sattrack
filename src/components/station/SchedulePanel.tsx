import { CalendarClock, MapPin, Plus, Trash2 } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import {
  CLOCK_WARN_MS,
  SCHEDULE_PRESETS,
  activePass,
  formatCountdown,
  locationFromObserver,
  nextPass,
  sameLocation,
  scheduleProblem,
  settingsForNew,
  type PassOutcome,
  type RecentOutcome,
  type SatelliteSettings,
  type ScheduledPass,
  type ScheduledSatellite,
  type ScheduleState,
} from '../../services/station/schedule';
import { useObserverStore } from '../../stores/observer-store';
import { useSatelliteStore } from '../../stores/satellite-store';
import { useStationStore } from '../../stores/station-store';
import type { SatelliteRecord } from '../../types/satellite';
import { formatDuration, formatLatitude, formatLocal, formatLongitude, formatUtc } from '../../utils/format';
import { searchSatellites } from '../../utils/satellite-search';
import { Panel } from '../layout/Panel';
import { CommitInput, ConfirmButton, buttonClass, controlClass } from './controls';
import { formatMHz, formatRate, parseFrequencyInput } from './spectrum-layout';

const OUTCOME: Record<PassOutcome, { label: string; className: string }> = {
  scheduled: { label: 'Will record', className: 'text-ok' },
  recording: { label: 'Recording', className: 'text-danger' },
  waiting: { label: 'Waiting', className: 'text-warn' },
  skipped: { label: 'Skipped', className: 'text-faint' },
};
const RECENT: Record<RecentOutcome, string> = { recorded: 'text-ok', missed: 'text-danger', skipped: 'text-faint' };
const PASSES_SHOWN = 8;
const heading = 'text-[10px] font-medium uppercase tracking-[0.14em] text-faint';

/** The station's clock, ticking twice a second. */
function useStationNow(): number {
  const offset = useStationStore((s) => s.clockOffsetMs);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 500);
    return () => clearInterval(t);
  }, []);
  return now + offset;
}

const wholeNumber = (lo: number, hi: number) => (t: string) => {
  const v = Number(t);
  return t.trim() !== '' && Number.isInteger(v) && v >= lo && v <= hi ? v : null;
};

/** What is being recorded now, or what comes next. */
function NowBanner({ schedule, now }: { schedule: ScheduleState; now: number }) {
  const current = activePass(schedule);
  const next = nextPass(schedule, now);
  const problem = scheduleProblem(schedule);
  let text = null;
  if (current?.outcome === 'recording') {
    const untilLos = current.losMs - now;
    text = (
      <span className="text-danger">
        Recording {current.name} ·{' '}
        {untilLos > 0 ? <>LOS in <span className="font-mono tabular" data-testid="los-countdown">{formatCountdown(untilLos)}</span></> : 'past LOS, finishing'}
      </span>
    );
  } else if (current) {
    text = <span className="text-warn">Waiting to record {current.name}: {current.reason} · LOS in <span className="font-mono tabular">{formatCountdown(current.losMs - now)}</span></span>;
  } else if (schedule.enabled && problem) {
    text = <span className="text-warn">{problem}</span>;
  } else if (!schedule.enabled) {
    text = <span className="text-faint">Automatic recording is off. {problem ?? 'Passes below are what it would record.'}</span>;
  } else if (next) {
    text = (
      <span className="text-muted">
        Next: <span className="text-ink">{next.name}</span>, max {Math.round(next.maxElevationDeg)}°, starts in{' '}
        <span className="font-mono tabular text-ink">{formatCountdown(next.startMs - now)}</span> and retunes the receiver
      </span>
    );
  } else {
    text = <span className="text-faint">No pass to record in the next two days.</span>;
  }
  return <p className="min-w-0 flex-1 text-[12px]" data-testid="schedule-now">{text}</p>;
}

function DecodeSettings({ schedule, disabled }: { schedule: ScheduleState; disabled: boolean }) {
  const setSchedule = useStationStore((s) => s.setSchedule);
  const decode = useStationStore((s) => s.decode);
  if (!decode) return null;
  return (
    <div className="flex flex-wrap items-center gap-x-5 gap-y-2 border-b border-line px-3 py-2 text-[12px]" data-testid="decode-settings">
      <label className="flex items-center gap-2" title="After a pass is recorded, SatDump decodes it on the Pi with its satellite's pipeline (the Decode column), at low priority, one pass at a time.">
        <input
          type="checkbox"
          checked={schedule.decodeAfterPass}
          disabled={disabled}
          onChange={(e) => void setSchedule({ decodeAfterPass: e.target.checked })}
          className="accent-[#4cc2ff]"
        />
        <span className="text-muted">Decode passes on the Pi with SatDump</span>
      </label>
      <label className="flex items-center gap-2" title="Only when SatDump succeeded and made at least one image. The sidecar and the images stay. A failed decode always keeps the raw file.">
        <input
          type="checkbox"
          checked={schedule.deleteRawAfterDecode}
          disabled={disabled}
          onChange={(e) => void setSchedule({ deleteRawAfterDecode: e.target.checked })}
          className="accent-[#4cc2ff]"
        />
        <span className="text-muted">Delete the raw IQ file after a successful decode</span>
      </label>
      {!decode.available && (
        <span className="text-[11px] text-warn" title={decode.error ?? undefined}>
          SatDump is not installed on the Pi: passes are not decoded and raw files are kept.
        </span>
      )}
    </div>
  );
}

function GeneralSettings({ schedule, disabled }: { schedule: ScheduleState; disabled: boolean }) {
  const setSchedule = useStationStore((s) => s.setSchedule);
  const observer = useObserverStore((s) => s.location);
  const at = schedule.observer;
  const same = sameLocation(at, observer);
  return (
    <div className="flex flex-wrap items-center gap-x-5 gap-y-2 border-b border-line px-3 py-2 text-[12px]">
      <div className="flex items-center gap-2">
        <MapPin className="size-3.5 text-muted" aria-hidden />
        <span className="text-muted">Station location</span>
        <span className={`font-mono tabular ${at ? '' : 'text-warn'}`} data-testid="schedule-location">
          {at ? `${at.label ? `${at.label}, ` : ''}${formatLatitude(at.latitudeDeg)} ${formatLongitude(at.longitudeDeg)}, ${Math.round(at.altitudeM)} m` : 'not set'}
        </span>
        <button
          type="button"
          disabled={disabled || same}
          onClick={() => void setSchedule({ observer: locationFromObserver(observer) })}
          className={buttonClass}
          title={`SatTrack's observer: ${observer.label ?? 'unnamed'}, ${formatLatitude(observer.latitudeDeg)} ${formatLongitude(observer.longitudeDeg)}. Change it in the Tracking view.`}
        >
          {same ? "Same as SatTrack's observer" : "Use SatTrack's observer location"}
        </button>
        {!same && observer.source === 'default' && <span className="text-[11px] text-warn">SatTrack still uses its default location</span>}
      </div>
      <div className="flex items-center gap-1" title="Recording starts this long before AOS and ends this long after LOS">
        <span className="text-muted">Start</span>
        <CommitInput ariaLabel="Seconds before AOS" value={schedule.leadS} format={String} parse={wholeNumber(0, 300)} onCommit={(v) => void setSchedule({ leadS: v })} disabled={disabled} className="w-12 text-right" />
        <span className="text-muted">s before AOS, stop</span>
        <CommitInput ariaLabel="Seconds after LOS" value={schedule.trailS} format={String} parse={wholeNumber(0, 300)} onCommit={(v) => void setSchedule({ trailS: v })} disabled={disabled} className="w-12 text-right" />
        <span className="text-muted">s after LOS</span>
      </div>
      <label className="flex items-center gap-2" title="Manual tuning never blocks a pass: the pass retunes the receiver and the earlier settings come back after it.">
        <span className="text-muted">If a manual recording is running</span>
        <select
          value={schedule.whenRecording}
          disabled={disabled}
          onChange={(e) => void setSchedule({ whenRecording: e.target.value as ScheduleState['whenRecording'] })}
          className={controlClass}
        >
          <option value="wait">wait for it to end</option>
          <option value="take_over">stop it and record the pass</option>
        </select>
      </label>
    </div>
  );
}

function elementsNote(sat: ScheduledSatellite, now: number): { text: string; className: string } {
  const e = sat.elements;
  if (!e) return { text: sat.enabled ? 'not downloaded yet' : '--', className: 'text-faint' };
  if (e.epochMs === null) return { text: e.error ?? 'none', className: 'text-danger' };
  const age = formatDuration(now - e.epochMs);
  if (e.error) return { text: `${age} old (${e.error})`, className: 'text-warn' };
  return { text: `${age} old`, className: now - e.epochMs > 7 * 86_400_000 ? 'text-warn' : 'text-faint' };
}

function SatelliteRow({ sat, now, disabled }: { sat: ScheduledSatellite; now: number; disabled: boolean }) {
  const put = useStationStore((s) => s.putScheduledSatellite);
  const remove = useStationStore((s) => s.removeScheduledSatellite);
  const caps = useStationStore((s) => s.capabilities);
  const pipelines = useStationStore((s) => s.decode?.pipelines ?? null);
  const gains = useStationStore((s) => s.device?.gainsDb) ?? [];
  const set = (patch: Partial<SatelliteSettings>) => void put(sat.noradId, patch);
  const rates = [...new Set([...(caps?.sampleRatesHz ?? []), sat.sampleRateHz])].sort((a, b) => a - b);
  const gainOptions = [...new Set([...gains, sat.gainDb])].sort((a, b) => a - b);
  const [lo, hi] = caps?.freqRangeHz ?? [24e6, 1766e6];
  const note = elementsNote(sat, now);
  const label = (what: string) => `${sat.name}: ${what}`;
  return (
    <tr className="border-b border-line/60" data-testid={`schedule-sat-${sat.noradId}`}>
      <td className="px-3 py-1">
        <input type="checkbox" checked={sat.enabled} disabled={disabled} onChange={(e) => set({ enabled: e.target.checked })} aria-label={label('record automatically')} className="accent-[#4cc2ff]" />
      </td>
      <td className="px-2 py-1 whitespace-nowrap">
        {sat.name} <span className="font-mono text-[10px] text-faint">{sat.noradId}</span>
      </td>
      <td className="px-2 py-1">
        <CommitInput ariaLabel={label('priority')} value={sat.priority} format={String} parse={wholeNumber(0, 100)} onCommit={(v) => set({ priority: v })} disabled={disabled} className="w-12 text-right" />
      </td>
      <td className="px-2 py-1 whitespace-nowrap">
        <CommitInput
          ariaLabel={label('frequency, MHz')}
          value={sat.centerFreqHz}
          format={(v) => formatMHz(v, 4)}
          parse={(t) => {
            const hz = parseFrequencyInput(t);
            return hz !== null && hz >= lo && hz <= hi ? Math.round(hz) : null;
          }}
          onCommit={(v) => set({ centerFreqHz: v })}
          disabled={disabled}
          className="w-24 text-right"
        />
      </td>
      <td className="px-2 py-1">
        <select aria-label={label('sample rate')} value={sat.sampleRateHz} disabled={disabled} onChange={(e) => set({ sampleRateHz: Number(e.target.value) })} className={controlClass}>
          {rates.map((r) => <option key={r} value={r}>{formatRate(r)}</option>)}
        </select>
      </td>
      <td className="px-2 py-1">
        <select aria-label={label('format')} value={sat.format} disabled={disabled} onChange={(e) => set({ format: e.target.value })} className={controlClass}>
          {(caps?.formats ?? []).map((f) => <option key={f.id} value={f.id} title={f.label}>{f.id}</option>)}
        </select>
      </td>
      <td className="px-2 py-1">
        <select
          aria-label={label('gain')}
          value={sat.gainMode === 'auto' ? 'auto' : String(sat.gainDb)}
          disabled={disabled}
          onChange={(e) => set(e.target.value === 'auto' ? { gainMode: 'auto' } : { gainMode: 'manual', gainDb: Number(e.target.value) })}
          className={controlClass}
        >
          <option value="auto">AGC</option>
          {gainOptions.map((g) => <option key={g} value={String(g)}>{g.toFixed(1)} dB</option>)}
        </select>
      </td>
      <td className="px-2 py-1">
        <input type="checkbox" checked={sat.biasTee} disabled={disabled} onChange={(e) => set({ biasTee: e.target.checked })} aria-label={label('bias-tee')} className="accent-[#ffb454]" />
      </td>
      <td className="px-2 py-1 whitespace-nowrap">
        <CommitInput ariaLabel={label('minimum peak elevation, degrees')} value={sat.minElevationDeg} format={String} parse={wholeNumber(0, 90)} onCommit={(v) => set({ minElevationDeg: v })} disabled={disabled} className="w-12 text-right" />°
      </td>
      {pipelines && (
        <td className="px-2 py-1">
          <select
            aria-label={label('decode with')}
            value={sat.decodePipeline ?? ''}
            disabled={disabled}
            onChange={(e) => set({ decodePipeline: e.target.value || null })}
            className={`${controlClass} w-36 font-sans text-[11px]`}
            title="SatDump pipeline its passes are decoded with on the Pi"
          >
            <option value="">Do not decode</option>
            {sat.decodePipeline && !pipelines.some((p) => p.id === sat.decodePipeline) && <option value={sat.decodePipeline}>{sat.decodePipeline}</option>}
            {pipelines.map((p) => <option key={p.id} value={p.id}>{p.label}</option>)}
          </select>
        </td>
      )}
      <td className={`max-w-56 truncate px-2 py-1 text-[11px] ${note.className}`} title={note.text}>{note.text}</td>
      <td className="px-3 py-1">
        <div className="flex justify-end gap-1">
          <select
            aria-label={label('apply preset')}
            value=""
            disabled={disabled}
            onChange={(e) => {
              const preset = SCHEDULE_PRESETS.find((p) => p.id === e.target.value);
              if (preset) set(preset.settings);
            }}
            className={`${controlClass} w-20 font-sans text-[11px]`}
          >
            <option value="">Preset…</option>
            {SCHEDULE_PRESETS.map((p) => <option key={p.id} value={p.id}>{p.label}</option>)}
          </select>
          <ConfirmButton label={<Trash2 className="size-3" aria-label="Remove" />} confirmLabel="Remove?" title={`Remove ${sat.name} from the schedule`} disabled={disabled} onConfirm={() => void remove(sat.noradId)} />
        </div>
      </td>
    </tr>
  );
}

/** Search the loaded catalog, or pick from the Tracked list. */
function AddSatellite({ schedule, disabled }: { schedule: ScheduleState; disabled: boolean }) {
  const put = useStationStore((s) => s.putScheduledSatellite);
  const catalog = useSatelliteStore((s) => s.satellites);
  const tracked = useSatelliteStore((s) => s.trackedRecords);
  const [query, setQuery] = useState('');
  const taken = useMemo(() => new Set(schedule.satellites.map((s) => s.noradId)), [schedule.satellites]);
  const hits = useMemo(() => searchSatellites(catalog, query, 20).map((h) => h.record).filter((r) => !taken.has(r.noradId)).slice(0, 8), [catalog, query, taken]);
  const fromTracked = tracked.filter((r) => !taken.has(r.noradId));
  const add = (r: SatelliteRecord) => {
    const { settings, display } = useStationStore.getState();
    setQuery('');
    void put(r.noradId, settingsForNew(r, settings, display.recordFormat));
  };
  const chip = (r: SatelliteRecord) => (
    <button key={r.noradId} type="button" disabled={disabled} onClick={() => add(r)} className={`${buttonClass} flex items-center gap-1`} aria-label={`Schedule ${r.name}`}>
      <Plus className="size-3" aria-hidden /> {r.name} <span className="font-mono text-[10px] text-faint">{r.noradId}</span>
    </button>
  );
  return (
    <div className="space-y-1.5 px-3 py-2 text-[12px]">
      <div className="flex flex-wrap items-center gap-2">
        <input
          value={query}
          disabled={disabled}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && hits[0]) add(hits[0]);
            if (e.key === 'Escape') setQuery('');
          }}
          placeholder="Add a satellite: name or NORAD ID"
          aria-label="Add a satellite to the schedule"
          className={`${controlClass} w-64 font-sans`}
        />
        {query.trim() !== '' && (hits.length > 0 ? hits.map(chip) : <span className="text-faint">No match in the loaded catalog. Add the object in the Tracking view first.</span>)}
      </div>
      {query.trim() === '' && fromTracked.length > 0 && (
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="text-faint">From your Tracked list:</span>
          {fromTracked.slice(0, 12).map(chip)}
        </div>
      )}
    </div>
  );
}

function PassRow({ pass, now, schedule, disabled }: { pass: ScheduledPass; now: number; schedule: ScheduleState; disabled: boolean }) {
  const setAction = useStationStore((s) => s.setPassAction);
  const stop = useStationStore((s) => s.stopRecording);
  const act = (action: ScheduledPass['action']) => void setAction(pass.noradId, pass.aos, action);
  const outcome = pass.outcome === 'scheduled' && !schedule.enabled ? { label: 'Off', className: 'text-faint' } : OUTCOME[pass.outcome];
  const started = pass.aosMs <= now;
  const mayTakeOver = pass.outcome !== 'skipped' && pass.outcome !== 'recording' && schedule.whenRecording === 'wait';
  return (
    <tr className={`border-b border-line/60 ${pass.outcome === 'skipped' ? 'text-faint' : ''}`} data-testid="schedule-pass" data-outcome={pass.outcome}>
      <td className="px-3 py-1 whitespace-nowrap">{pass.name}</td>
      <td className="px-2 py-1 font-mono tabular whitespace-nowrap" title={formatUtc(pass.aosMs)}>{formatLocal(pass.aosMs)}</td>
      <td className="px-2 py-1 text-right font-mono tabular">{started ? <span className="font-sans">in progress</span> : formatCountdown(pass.aosMs - now)}</td>
      <td className="px-2 py-1 text-right font-mono tabular">{formatCountdown(pass.losMs - pass.aosMs)}</td>
      <td className="px-2 py-1 text-right font-mono tabular">{Math.round(pass.maxElevationDeg)}°</td>
      <td className={`px-2 py-1 ${outcome.className}`}>
        {outcome.label}
        {pass.reason && <span className="text-[11px]">: {pass.reason}</span>}
        {pass.action === 'take_over' && pass.outcome !== 'recording' && <span className="text-[11px] text-warn"> · will stop a manual recording</span>}
      </td>
      <td className="px-3 py-1">
        <div className="flex justify-end gap-1">
          {mayTakeOver && (
            <button type="button" disabled={disabled} aria-pressed={pass.action === 'take_over'} onClick={() => act(pass.action === 'take_over' ? 'auto' : 'take_over')} className={`${buttonClass} ${pass.action === 'take_over' ? 'border-warn text-warn' : ''}`} title="Stop a manual recording if one is running when this pass starts">
              Take over
            </button>
          )}
          {pass.outcome === 'recording' ? (
            <button type="button" disabled={disabled} onClick={() => void stop()} className={buttonClass} title="Stop recording this pass">Stop</button>
          ) : pass.action === 'skip' ? (
            <button type="button" disabled={disabled} onClick={() => act('auto')} className={buttonClass} title="Record this pass after all">Undo skip</button>
          ) : (
            pass.outcome !== 'skipped' && (
              <button type="button" disabled={disabled} onClick={() => act('skip')} className={buttonClass} title="Do not record this pass">Skip</button>
            )
          )}
        </div>
      </td>
    </tr>
  );
}

/** Automatic recording: the Pi's own schedule, edited and shown here. */
export function SchedulePanel() {
  const schedule = useStationStore((s) => s.schedule);
  const connected = useStationStore((s) => s.phase === 'connected');
  const offset = useStationStore((s) => s.clockOffsetMs);
  const setSchedule = useStationStore((s) => s.setSchedule);
  const decodes = useStationStore((s) => s.decode !== null);
  const [showAll, setShowAll] = useState(false);
  const now = useStationNow();

  if (!schedule) {
    return (
      <Panel title="Automatic recording" icon={CalendarClock}>
        <p className="px-3 py-3 text-[12px] text-faint">This station cannot record passes on its own. Update the station service on the Pi.</p>
      </Panel>
    );
  }
  const disabled = !connected;
  const upcoming = schedule.passes.filter((p) => p.losMs > now || p.outcome === 'recording');
  const passes = showAll ? upcoming : upcoming.slice(0, PASSES_SHOWN);
  return (
    <Panel
      title="Automatic recording"
      icon={CalendarClock}
      actions={
        <button
          type="button"
          role="switch"
          aria-checked={schedule.enabled}
          aria-label="Automatic recording"
          disabled={disabled}
          onClick={() => void setSchedule({ enabled: !schedule.enabled })}
          className={`${buttonClass} w-14 ${schedule.enabled ? 'border-ok text-ok' : ''}`}
          title={schedule.enabled ? 'Turn off. A pass being recorded stops.' : 'The station records the passes below on its own, with no browser open.'}
        >
          {schedule.enabled ? 'On' : 'Off'}
        </button>
      }
    >
      <div className="flex items-center gap-3 border-b border-line px-3 py-2">
        <NowBanner schedule={schedule} now={now} />
        {Math.abs(offset) > CLOCK_WARN_MS && (
          <span className="text-[11px] text-warn" role="alert">
            The station's clock is {formatDuration(offset)} {offset > 0 ? 'ahead of' : 'behind'} this computer. Recordings follow the station's clock.
          </span>
        )}
      </div>
      <GeneralSettings schedule={schedule} disabled={disabled} />
      <DecodeSettings schedule={schedule} disabled={disabled} />
      {schedule.satellites.length > 0 && (
        <div className="overflow-x-auto">
          <table className="w-full min-w-[1240px] text-left text-[12px]" data-testid="schedule-satellites">
            <thead className={heading}>
              <tr className="border-b border-line">
                <th className="px-3 py-1.5 font-medium">On</th>
                <th className="px-2 py-1.5 font-medium">Satellite</th>
                <th className="px-2 py-1.5 font-medium" title="0 to 100. The higher one records when passes overlap.">Priority</th>
                <th className="px-2 py-1.5 font-medium">MHz</th>
                <th className="px-2 py-1.5 font-medium">Rate</th>
                <th className="px-2 py-1.5 font-medium">Format</th>
                <th className="px-2 py-1.5 font-medium">Gain</th>
                <th className="px-2 py-1.5 font-medium">Bias-tee</th>
                <th className="px-2 py-1.5 font-medium" title="Passes that peak lower are not recorded. A recorded pass runs from horizon to horizon.">Min. peak</th>
                {decodes && <th className="px-2 py-1.5 font-medium" title="SatDump pipeline its passes are decoded with on the Pi">Decode</th>}
                <th className="px-2 py-1.5 font-medium">Elements</th>
                <th className="px-3 py-1.5" />
              </tr>
            </thead>
            <tbody>
              {schedule.satellites.map((s) => <SatelliteRow key={s.noradId} sat={s} now={now} disabled={disabled} />)}
            </tbody>
          </table>
        </div>
      )}
      <AddSatellite schedule={schedule} disabled={disabled} />
      {upcoming.length > 0 && (
        <div className="overflow-x-auto border-t border-line">
          <table className="w-full min-w-[820px] text-left text-[12px]" data-testid="schedule-passes">
            <thead className={heading}>
              <tr className="border-b border-line">
                <th className="px-3 py-1.5 font-medium">Upcoming pass</th>
                <th className="px-2 py-1.5 font-medium">AOS (local)</th>
                <th className="px-2 py-1.5 text-right font-medium">In</th>
                <th className="px-2 py-1.5 text-right font-medium">Length</th>
                <th className="px-2 py-1.5 text-right font-medium">Max el.</th>
                <th className="px-2 py-1.5 font-medium">Outcome</th>
                <th className="px-3 py-1.5" />
              </tr>
            </thead>
            <tbody>
              {passes.map((p) => <PassRow key={`${p.noradId}-${p.aos}`} pass={p} now={now} schedule={schedule} disabled={disabled} />)}
            </tbody>
          </table>
          {upcoming.length > PASSES_SHOWN && (
            <button type="button" onClick={() => setShowAll(!showAll)} className="px-3 py-1.5 text-[11px] text-muted hover:text-ink">
              {showAll ? 'Show fewer' : `Show all ${upcoming.length} passes`}
            </button>
          )}
        </div>
      )}
      {schedule.recent.length > 0 && (
        <details className="border-t border-line px-3 py-2 text-[12px]" data-testid="schedule-recent">
          <summary className={`${heading} cursor-pointer`}>Recent passes ({schedule.recent.length})</summary>
          <ul className="mt-1.5 space-y-0.5">
            {schedule.recent.map((r) => (
              <li key={`${r.noradId}-${r.aosMs}-${r.recordings[0] ?? ''}`} className="flex flex-wrap gap-x-3">
                <span className="font-mono tabular text-muted" title={formatUtc(r.aosMs)}>{formatLocal(r.aosMs)}</span>
                <span>{r.name}{r.maxElevationDeg !== null && <span className="text-faint"> {Math.round(r.maxElevationDeg)}°</span>}</span>
                <span className={RECENT[r.outcome]}>{r.outcome}{r.reason && `: ${r.reason}`}</span>
              </li>
            ))}
          </ul>
        </details>
      )}
    </Panel>
  );
}
