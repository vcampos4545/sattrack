import { ChevronLeft, ChevronRight, ChevronsLeft, ChevronsRight, Circle, Square } from 'lucide-react';
import { useEffect, useState } from 'react';
import { TUNE_STEPS_HZ, useStationStore } from '../../stores/station-store';
import { CommitInput, Row, Section, buttonClass, controlClass } from './controls';
import {
  clampFreq,
  formatBytes,
  formatElapsed,
  formatMHz,
  formatRate,
  parseFrequencyInput,
  recordingBytesPerSecond,
  snapToStep,
} from './spectrum-layout';

const FRAME_RATES = [5, 10, 15, 20, 25, 30];
const AVERAGING = [1, 2, 4, 8, 16, 32];
/** Meteor-M LRPT downlinks. */
const PRESETS_HZ = [137_100_000, 137_900_000];
const DEFAULT_FREQ_RANGE: [number, number] = [24e6, 1766e6];

const withCurrent = (list: number[], current: number) => [...new Set([...list, current])].sort((a, b) => a - b);
const formatStep = (hz: number) => (hz >= 1e6 ? `${hz / 1e6} MHz` : `${hz / 1e3} kHz`);

function useControls() {
  const settings = useStationStore((s) => s.settings);
  const phase = useStationStore((s) => s.phase);
  const update = useStationStore((s) => s.updateSettings);
  return { settings, disabled: phase !== 'connected' || !settings, update };
}

export function TuningSection() {
  const { settings, disabled, update } = useControls();
  const step = useStationStore((s) => s.display.tuneStepHz);
  const setDisplay = useStationStore((s) => s.setDisplay);
  const range = useStationStore((s) => s.capabilities?.freqRangeHz ?? DEFAULT_FREQ_RANGE);
  const center = settings?.centerFreqHz ?? 0;
  const tune = (hz: number) => void update({ centerFreqHz: clampFreq(Math.round(hz), range) });
  const stepBy = (n: number) => tune(snapToStep(center, step) + n * step);

  return (
    <Section title="Frequency">
      <div className="flex items-stretch gap-1">
        <button type="button" disabled={disabled} onClick={() => stepBy(-10)} className={buttonClass} aria-label={`Down ${formatStep(step * 10)}`} title={`-${formatStep(step * 10)}`}>
          <ChevronsLeft className="size-3.5" aria-hidden />
        </button>
        <button type="button" disabled={disabled} onClick={() => stepBy(-1)} className={buttonClass} aria-label={`Down ${formatStep(step)}`} title={`-${formatStep(step)}`}>
          <ChevronLeft className="size-3.5" aria-hidden />
        </button>
        <div className="relative min-w-0 flex-1">
          <CommitInput
            ariaLabel="Center frequency, MHz"
            value={center}
            format={(v) => formatMHz(v, 6)}
            parse={(t) => {
              const hz = parseFrequencyInput(t);
              return hz !== null && hz >= range[0] && hz <= range[1] ? hz : null;
            }}
            onCommit={tune}
            disabled={disabled}
            className="w-full py-1 pr-10 text-right text-[16px] text-accent"
          />
          <span className="pointer-events-none absolute top-1/2 right-2 -translate-y-1/2 text-[11px] text-faint">MHz</span>
        </div>
        <button type="button" disabled={disabled} onClick={() => stepBy(1)} className={buttonClass} aria-label={`Up ${formatStep(step)}`} title={`+${formatStep(step)}`}>
          <ChevronRight className="size-3.5" aria-hidden />
        </button>
        <button type="button" disabled={disabled} onClick={() => stepBy(10)} className={buttonClass} aria-label={`Up ${formatStep(step * 10)}`} title={`+${formatStep(step * 10)}`}>
          <ChevronsRight className="size-3.5" aria-hidden />
        </button>
      </div>
      <Row label="Step" htmlFor="tune-step" hint="Step for the buttons and the mouse wheel; click and drag tuning snaps to it">
        <select id="tune-step" value={step} onChange={(e) => setDisplay({ tuneStepHz: Number(e.target.value) })} className={controlClass}>
          {TUNE_STEPS_HZ.map((s) => (
            <option key={s} value={s}>
              {formatStep(s)}
            </option>
          ))}
        </select>
      </Row>
      <Row label="Meteor LRPT" hint="Meteor-M downlink frequencies">
        {PRESETS_HZ.map((hz) => (
          <button
            key={hz}
            type="button"
            disabled={disabled}
            onClick={() => tune(hz)}
            className={`${buttonClass} font-mono ${center === hz ? 'border-accent text-accent' : ''}`}
          >
            {formatMHz(hz, 3)}
          </button>
        ))}
      </Row>
    </Section>
  );
}

export function DeviceSection() {
  const { settings, disabled, update } = useControls();
  const caps = useStationStore((s) => s.capabilities);
  const device = useStationStore((s) => s.device);
  const recording = useStationStore((s) => s.status?.recording ?? null);
  const gains = device?.gainsDb ?? [];
  const gainIndex = settings ? Math.max(0, gains.findIndex((g) => g === settings.gainDb)) : 0;
  const [gainDraft, setGainDraft] = useState<number | null>(null);
  useEffect(() => setGainDraft(null), [settings?.gainDb]);
  const shownGain = gainDraft !== null ? gains[gainDraft] : settings?.gainDb;

  return (
    <Section title="Device">
      <Row label="Sample rate" htmlFor="sample-rate" hint={recording ? 'Locked while recording' : 'RTL-SDR sample rate'}>
        <select
          id="sample-rate"
          value={settings?.sampleRateHz ?? ''}
          disabled={disabled || recording !== null}
          onChange={(e) => void update({ sampleRateHz: Number(e.target.value) })}
          className={controlClass}
        >
          {settings &&
            withCurrent(caps?.sampleRatesHz ?? [], settings.sampleRateHz).map((r) => (
              <option key={r} value={r}>
                {formatRate(r)}
              </option>
            ))}
        </select>
      </Row>
      <Row label="Gain" hint="Manual tuner gain, or the tuner's automatic gain control">
        <div className="flex border border-line" role="group" aria-label="Gain mode">
          {(['manual', 'auto'] as const).map((m) => (
            <button
              key={m}
              type="button"
              disabled={disabled}
              aria-pressed={settings?.gainMode === m}
              onClick={() => void update({ gainMode: m })}
              className={`px-2 py-0.5 text-[11px] disabled:opacity-40 ${settings?.gainMode === m ? 'bg-panel-raised text-ink' : 'text-faint hover:text-ink'}`}
            >
              {m === 'auto' ? 'AGC' : 'Manual'}
            </button>
          ))}
        </div>
      </Row>
      <div className="flex items-center gap-2">
        <input
          type="range"
          aria-label="Manual gain"
          min={0}
          max={Math.max(0, gains.length - 1)}
          step={1}
          value={gainDraft ?? gainIndex}
          disabled={disabled || settings?.gainMode !== 'manual' || gains.length === 0}
          onChange={(e) => setGainDraft(Number(e.target.value))}
          onPointerUp={() => gainDraft !== null && void update({ gainDb: gains[gainDraft] })}
          onKeyUp={() => gainDraft !== null && void update({ gainDb: gains[gainDraft] })}
          className="min-w-0 flex-1 accent-[#4cc2ff] disabled:opacity-40"
        />
        <span className="w-16 text-right font-mono text-[12px] tabular">
          {settings?.gainMode === 'auto' ? 'auto' : shownGain !== undefined ? `${shownGain.toFixed(1)} dB` : '--'}
        </span>
      </div>
      <Row label="PPM" htmlFor="ppm" hint="Frequency correction for the dongle's crystal, parts per million">
        <CommitInput
          id="ppm"
          value={settings?.ppm ?? 0}
          format={(v) => String(v)}
          parse={(t) => {
            const v = Number(t);
            const [lo, hi] = caps?.ppmRange ?? [-200, 200];
            return t.trim() !== '' && Number.isInteger(v) && v >= lo && v <= hi ? v : null;
          }}
          onCommit={(v) => void update({ ppm: v })}
          disabled={disabled}
          inputMode="numeric"
          className="w-16 text-right"
        />
      </Row>
      <Row
        label="Bias-tee"
        hint={
          device?.supportsBiasTee === false
            ? 'Not supported by the librtlsdr build on the station'
            : 'Powers an LNA through the coax (RTL-SDR Blog V3/V4). Do not enable with an antenna that shorts DC.'
        }
      >
        <button
          type="button"
          role="switch"
          aria-checked={settings?.biasTee ?? false}
          aria-label="Bias-tee"
          disabled={disabled || device?.supportsBiasTee === false}
          onClick={() => settings && void update({ biasTee: !settings.biasTee })}
          className={`${buttonClass} w-14 ${settings?.biasTee ? 'border-warn text-warn' : ''}`}
        >
          {settings?.biasTee ? 'On' : 'Off'}
        </button>
      </Row>
    </Section>
  );
}

export function SpectrumSection() {
  const { settings, disabled, update } = useControls();
  const caps = useStationStore((s) => s.capabilities);
  const binHz = settings ? settings.sampleRateHz / settings.fftSize : 0;
  return (
    <Section title="Spectrum" aside={settings && <span className="font-mono text-[10px] text-faint">{(binHz / 1e3).toFixed(binHz < 1000 ? 2 : 1)} kHz/bin</span>}>
      <Row label="FFT size" htmlFor="fft-size" hint="More bins: finer frequency detail, more data per frame">
        <select id="fft-size" value={settings?.fftSize ?? ''} disabled={disabled} onChange={(e) => void update({ fftSize: Number(e.target.value) })} className={controlClass}>
          {settings && withCurrent(caps?.fftSizes ?? [], settings.fftSize).map((n) => <option key={n} value={n}>{n}</option>)}
        </select>
      </Row>
      <Row label="Frame rate" htmlFor="frame-rate" hint="Spectrum frames per second sent to each browser">
        <select id="frame-rate" value={settings?.frameRateHz ?? ''} disabled={disabled} onChange={(e) => void update({ frameRateHz: Number(e.target.value) })} className={controlClass}>
          {settings && withCurrent(FRAME_RATES, settings.frameRateHz).map((n) => <option key={n} value={n}>{n} fps</option>)}
        </select>
      </Row>
      <Row label="Averaging" htmlFor="averaging" hint="FFTs averaged into each frame: smoother noise floor">
        <select id="averaging" value={settings?.averaging ?? ''} disabled={disabled} onChange={(e) => void update({ averaging: Number(e.target.value) })} className={controlClass}>
          {settings && withCurrent(AVERAGING, settings.averaging).map((n) => <option key={n} value={n}>{n}×</option>)}
        </select>
      </Row>
    </Section>
  );
}

export function RecordingSection() {
  const settings = useStationStore((s) => s.settings);
  const phase = useStationStore((s) => s.phase);
  const device = useStationStore((s) => s.device);
  const caps = useStationStore((s) => s.capabilities);
  const status = useStationStore((s) => s.status);
  const lastStopped = useStationStore((s) => s.lastStopped);
  const format = useStationStore((s) => s.display.recordFormat);
  const setDisplay = useStationStore((s) => s.setDisplay);
  const start = useStationStore((s) => s.startRecording);
  const stop = useStationStore((s) => s.stopRecording);
  const [busy, setBusy] = useState(false);

  const recording = status?.recording ?? null;
  const disk = status?.disk ?? null;
  const formats = caps?.formats ?? [];
  const fmt = formats.find((f) => f.id === format) ?? formats[0];
  const rate = settings && fmt ? recordingBytesPerSecond(fmt.bytesPerSample, settings.sampleRateHz) : null;
  const usable = disk ? Math.max(0, disk.freeBytes - disk.minFreeBytes) : null;
  const canStart = phase === 'connected' && device?.connected === true && !recording && !busy && fmt !== undefined;

  const run = async (fn: () => Promise<boolean>) => {
    setBusy(true);
    try {
      await fn();
    } finally {
      setBusy(false);
    }
  };

  return (
    <Section title="Recording">
      <Row label="Format" htmlFor="rec-format" hint="Raw IQ format written on the station">
        <select
          id="rec-format"
          value={fmt?.id ?? ''}
          disabled={recording !== null || formats.length === 0}
          onChange={(e) => setDisplay({ recordFormat: e.target.value })}
          className={`${controlClass} max-w-[190px]`}
        >
          {formats.map((f) => (
            <option key={f.id} value={f.id}>
              {f.label}
            </option>
          ))}
        </select>
      </Row>
      {rate !== null && (
        <p className="text-[11px] text-faint">
          {formatBytes(rate)}/s at {formatRate(settings!.sampleRateHz)}
          {usable !== null && rate > 0 && <> · room for about {formatElapsed(usable / rate)}</>}
        </p>
      )}
      {recording ? (
        <button
          type="button"
          onClick={() => void run(stop)}
          disabled={busy}
          className="flex w-full items-center justify-center gap-2 border border-danger bg-danger/10 py-1.5 text-[12px] text-danger hover:bg-danger/20 disabled:opacity-50"
        >
          <Square className="size-3 fill-current" aria-hidden /> {recording.pass ? 'Stop automatic recording' : 'Stop recording'}
        </button>
      ) : (
        <button
          type="button"
          onClick={() => void run(start)}
          disabled={!canStart}
          className="flex w-full items-center justify-center gap-2 border border-line-strong py-1.5 text-[12px] hover:border-danger hover:text-danger disabled:cursor-not-allowed disabled:opacity-40"
        >
          <Circle className="size-3 fill-danger text-danger" aria-hidden /> Start recording
        </button>
      )}
      {recording && (
        <div className="grid grid-cols-2 gap-x-3 gap-y-0.5 font-mono text-[12px] tabular" data-testid="recording-status">
          <span className="text-faint">Elapsed</span>
          <span className="text-right text-danger">{formatElapsed(recording.elapsedS)}</span>
          <span className="text-faint">Written</span>
          <span className="text-right">{formatBytes(recording.bytes)}</span>
          <span className="text-faint">Samples</span>
          <span className="text-right">{recording.samples.toLocaleString()}</span>
          {recording.droppedSamples > 0 && (
            <>
              <span className="text-warn">Dropped</span>
              <span className="text-right text-warn">{recording.droppedSamples.toLocaleString()}</span>
            </>
          )}
          <span className="col-span-2 truncate text-[10px] text-faint" title={recording.name}>
            {recording.name}
          </span>
        </div>
      )}
      {!recording && lastStopped && (
        <p className={`text-[11px] ${lastStopped.stopReason === 'stopped by user' || lastStopped.stopReason === 'end of pass' ? 'text-faint' : 'text-warn'}`}>
          Last recording stopped: {lastStopped.stopReason ?? 'unknown'} after {formatElapsed(lastStopped.elapsedS)}, {formatBytes(lastStopped.bytes)}
          {lastStopped.droppedSamples > 0 && `, ${lastStopped.droppedSamples.toLocaleString()} samples dropped`}.
        </p>
      )}
      {disk && (
        <div className="space-y-0.5">
          <div className="flex justify-between text-[11px]">
            <span className="text-faint">Free on station</span>
            <span className={`font-mono tabular ${usable === 0 ? 'text-danger' : 'text-muted'}`}>
              {formatBytes(disk.freeBytes)} of {formatBytes(disk.totalBytes)}
            </span>
          </div>
          <div className="h-1 bg-line" aria-hidden>
            <div className="h-full bg-accent/60" style={{ width: `${Math.min(100, (1 - disk.freeBytes / Math.max(1, disk.totalBytes)) * 100)}%` }} />
          </div>
          <p className="text-[10px] text-faint">Stops automatically below {formatBytes(disk.minFreeBytes)} free.</p>
        </div>
      )}
    </Section>
  );
}
