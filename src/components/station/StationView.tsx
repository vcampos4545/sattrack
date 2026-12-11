import { AudioWaveform, SlidersHorizontal, X } from 'lucide-react';
import { useCallback, useState, type ReactNode } from 'react';
import { useStationStore } from '../../stores/station-store';
import { ErrorBoundary } from '../layout/ErrorBoundary';
import { Panel } from '../layout/Panel';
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

const REPO_URL = 'https://github.com/vcampos4545/sattrack';
const STATION_DOCS_URL = `${REPO_URL}/blob/main/station/README.md`;

function DocLink({ href, children }: { href: string; children: ReactNode }) {
  return (
    <a href={href} target="_blank" rel="noreferrer" className="text-accent underline-offset-2 hover:underline">
      {children}
    </a>
  );
}

function SetupHelp() {
  return (
    <div className="flex flex-1 items-start justify-center bg-panel p-8">
      <div className="max-w-xl space-y-3 text-[13px] leading-relaxed text-muted">
        <h2 className="text-[11px] font-medium uppercase tracking-[0.12em] text-ink">Ground station receiver</h2>
        <p>
          This view controls a satellite ground station: an RTL-SDR radio on a Raspberry Pi running SatTrack's station service.
          Once connected you can watch the live spectrum and waterfall, tune the receiver, record satellite passes by hand or on a
          schedule, and decode recorded passes into images on the Pi.
        </p>
        <p>
          It needs your own hardware running the station service. No station is connected by default, and the rest of SatTrack
          (globe, passes, ground track) works without one.
        </p>
        <p>
          <span className="text-ink">Have a station running?</span> Enter its host name or IP address above (port 8765 by
          default), add the token if you set one, and click Connect.
        </p>
        <p>
          <span className="text-ink">Want to set one up?</span> The{' '}
          <DocLink href={STATION_DOCS_URL}>station setup guide</DocLink> covers installing it on the Pi, the SDR driver and starting it on boot.
          To try it without hardware, run the simulator from a clone of the{' '}
          <DocLink href={REPO_URL}>GitHub repository</DocLink> and connect to{' '}
          <span className="font-mono text-ink">localhost</span>:
        </p>
        <pre className="overflow-x-auto border border-line bg-base px-3 py-2 font-mono text-[12px] text-ink">
          cd station{'\n'}python3 -m venv .venv && .venv/bin/pip install -e .{'\n'}.venv/bin/python -m sattrack_station --simulate
        </pre>
        <p>
          The station speaks plain WebSocket (ws://), which browsers only allow from a page served over http://, such as a local copy
          of SatTrack started with npm run dev. To connect from an https:// page like this one, put the station behind an https proxy
          (for example <span className="font-mono text-ink">tailscale serve --bg 8765</span> on the Pi), start it with{' '}
          <span className="font-mono text-ink">--allow-origin</span> set to this site's address and a token, then enter the{' '}
          <span className="font-mono text-ink">https://</span> address above (port 443 unless it names another).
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
                  <RangeControls shown={shown} />
                </div>
              } className="h-[70vh] lg:h-auto">
              <ErrorBoundary name="Spectrum and waterfall">
                <SpectrumWaterfall shownRange={onRange} />
              </ErrorBoundary>
            </Panel>
            <Panel title="Receiver" icon={SlidersHorizontal} bodyClassName="overflow-y-auto">
              <TuningSection />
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
