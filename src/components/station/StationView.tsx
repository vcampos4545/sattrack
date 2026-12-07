import { AudioWaveform, SlidersHorizontal, X } from 'lucide-react';
import { useCallback, useState } from 'react';
import { useStationStore } from '../../stores/station-store';
import { ErrorBoundary } from '../layout/ErrorBoundary';
import { Panel } from '../layout/Panel';
import { AudioSection } from './AudioSection';
import { ConnectionBar } from './ConnectionBar';
import { DecodesPanel } from './DecodesPanel';
import { CommitInput, controlClass } from './controls';
import { RecordingsList } from './RecordingsList';
import { SchedulePanel } from './SchedulePanel';
import { SpectrumWaterfall } from './SpectrumWaterfall';
import { DeviceSection, RecordingSection, SpectrumSection, TuningSection } from './StationControls';
import type { DbRange } from './spectrum-layout';

function RangeControls({ shown }: { shown: DbRange | null }) {
  const display = useStationStore((s) => s.display);
  const setDisplay = useStationStore((s) => s.setDisplay);
  const min = display.autoRange && shown ? Math.round(shown.min) : display.dbMin;
  const max = display.autoRange && shown ? Math.round(shown.max) : display.dbMax;
  const parse = (t: string) => {
    const v = Number(t);
    return t.trim() !== '' && Number.isFinite(v) && v >= -200 && v <= 50 ? Math.round(v) : null;
  };
  return (
    <div className="flex items-center gap-1 font-mono text-[11px]" aria-label="Color range">
      <span className="font-sans text-faint">Range</span>
      <CommitInput
        ariaLabel="Range minimum, dB"
        value={min}
        format={String}
        parse={parse}
        onCommit={(v) => setDisplay({ autoRange: false, dbMin: Math.min(v, max - 1), dbMax: max })}
        className="w-12 text-right text-[11px]"
      />
      <span className="text-faint">to</span>
      <CommitInput
        ariaLabel="Range maximum, dB"
        value={max}
        format={String}
        parse={parse}
        onCommit={(v) => setDisplay({ autoRange: false, dbMin: min, dbMax: Math.max(v, min + 1) })}
        className="w-12 text-right text-[11px]"
      />
      <span className="text-faint">dB</span>
      <button
        type="button"
        aria-pressed={display.autoRange}
        onClick={() => setDisplay(display.autoRange ? { autoRange: false, dbMin: min, dbMax: max } : { autoRange: true })}
        className={`${controlClass} font-sans text-[11px] ${display.autoRange ? 'border-accent text-accent' : 'text-muted'}`}
        title="Follow the noise floor and the strongest signal"
      >
        Auto
      </button>
    </div>
  );
}

const CLICK_LABEL = { listen: 'Listen', center: 'Center' } as const;

/** What a click on the spectrum sets. The other choice is Shift+click, and this toggle is how touch screens reach it. */
function ClickControls() {
  const clickSets = useStationStore((s) => s.display.clickSets);
  const setDisplay = useStationStore((s) => s.setDisplay);
  const hasAudio = useStationStore((s) => s.capabilities?.audio != null);
  if (!hasAudio) return null;
  return (
    <div className="flex items-center gap-1 text-[11px]" role="group" aria-label="Click sets">
      <span className="hidden text-faint sm:inline">Click sets</span>
      <div className="flex border border-line">
        {(['listen', 'center'] as const).map((c) => (
          <button
            key={c}
            type="button"
            aria-pressed={clickSets === c}
            onClick={() => setDisplay({ clickSets: c })}
            title={c === 'listen' ? 'Click sets the listening frequency; Shift+click centers the receiver' : 'Click centers the receiver; Shift+click sets the listening frequency'}
            className={`px-1.5 py-0.5 ${clickSets === c ? 'bg-panel-raised text-ink' : 'text-faint hover:text-ink'}`}
          >
            {CLICK_LABEL[c]}
          </button>
        ))}
      </div>
    </div>
  );
}

function CommandError() {
  const error = useStationStore((s) => s.commandError);
  const dismiss = useStationStore((s) => s.dismissError);
  if (!error) return null;
  return (
    <div className="flex items-center gap-2 border-b border-danger/40 bg-danger/10 px-3 py-1.5 text-[12px] text-danger" role="alert">
      <span className="min-w-0 flex-1">{error}</span>
      <button type="button" onClick={dismiss} aria-label="Dismiss" className="text-danger/80 hover:text-danger">
        <X className="size-3.5" aria-hidden />
      </button>
    </div>
  );
}

function SetupHelp() {
  return (
    <div className="flex flex-1 items-start justify-center bg-panel p-8">
      <div className="max-w-xl space-y-3 text-[13px] leading-relaxed text-muted">
        <h2 className="text-[11px] font-medium uppercase tracking-[0.12em] text-ink">Ground station receiver</h2>
        <p>
          Connect to the station service on the Raspberry Pi that holds the RTL-SDR. It computes the spectrum, demodulates FM and
          records raw IQ to the Pi's own disk; this page controls it, shows the live spectrum and plays the audio. The rest of SatTrack works without it.
        </p>
        <p>
          Enter the Pi's host name or IP above (port 8765 by default). To try it without hardware, run the simulator on this
          computer and connect to <span className="font-mono text-ink">localhost</span>:
        </p>
        <pre className="overflow-x-auto border border-line bg-base px-3 py-2 font-mono text-[12px] text-ink">
          cd station{'\n'}python3 -m venv .venv && .venv/bin/pip install -e .{'\n'}.venv/bin/python -m sattrack_station --simulate
        </pre>
        <p>
          Setup on the Pi, the systemd unit and the protocol are in <span className="font-mono">station/README.md</span>. The
          station is meant for a trusted home network.
        </p>
      </div>
    </div>
  );
}

/** The Station view: connection, live spectrum and waterfall, SDR controls, recordings. */
export function StationView() {
  const phase = useStationStore((s) => s.phase);
  const hasState = useStationStore((s) => s.settings !== null);
  const [shown, setShown] = useState<DbRange | null>(null);
  const onRange = useCallback((r: DbRange) => setShown((prev) => (prev && Math.round(prev.min) === Math.round(r.min) && Math.round(prev.max) === Math.round(r.max) ? prev : r)), []);

  return (
    <main className="flex flex-1 flex-col gap-px bg-line p-px">
      <ConnectionBar />
      <CommandError />
      {!hasState ? (
        phase === 'idle' ? (
          <SetupHelp />
        ) : (
          <div className="flex flex-1 items-center justify-center bg-panel p-8 text-[13px] text-muted">Waiting for the station…</div>
        )
      ) : (
        <>
          <div className={`grid min-h-[560px] grid-cols-1 gap-px lg:h-[calc(100vh-11rem)] lg:grid-cols-[minmax(0,1fr)_330px] ${phase === 'connected' ? '' : 'opacity-60'}`}>
            <Panel title="Spectrum and waterfall" icon={AudioWaveform} actions={
                <div className="flex items-center gap-3 whitespace-nowrap">
                  <ClickControls />
                  <RangeControls shown={shown} />
                </div>
              } className="h-[70vh] lg:h-auto">
              <ErrorBoundary name="Spectrum and waterfall">
                <SpectrumWaterfall shownRange={onRange} />
              </ErrorBoundary>
            </Panel>
            <Panel title="Receiver" icon={SlidersHorizontal} bodyClassName="overflow-y-auto">
              <TuningSection />
              <AudioSection />
              <DeviceSection />
              <SpectrumSection />
              <RecordingSection />
            </Panel>
          </div>
          <SchedulePanel />
          <DecodesPanel />
          <RecordingsList />
        </>
      )}
    </main>
  );
}
