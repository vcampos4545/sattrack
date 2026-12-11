import { Loader2, Plug, PlugZap, RadioTower, RefreshCw, Unplug } from 'lucide-react';
import { useEffect, useState, type FormEvent } from 'react';
import type { StationPhase } from '../../services/station/station-client';
import { connectionHostLabel, useStationStore } from '../../stores/station-store';
import { buttonClass, controlClass } from './controls';

export const PHASE_LABEL: Record<StationPhase, string> = {
  idle: 'Not connected',
  connecting: 'Connecting',
  connected: 'Connected',
  reconnecting: 'Reconnecting',
  unauthorized: 'Token rejected',
  'forbidden-origin': 'Origin not allowed',
  incompatible: 'Incompatible station',
};

export function phaseTone(phase: StationPhase): 'ok' | 'warn' | 'danger' | 'muted' {
  if (phase === 'connected') return 'ok';
  if (phase === 'connecting' || phase === 'reconnecting') return 'warn';
  if (phase === 'idle') return 'muted';
  return 'danger';
}

const TONE_CLASS = { ok: 'text-ok', warn: 'text-warn', danger: 'text-danger', muted: 'text-faint' } as const;
const DOT_CLASS = { ok: 'bg-ok', warn: 'bg-warn', danger: 'bg-danger', muted: 'bg-faint' } as const;

export function PhaseDot({ phase }: { phase: StationPhase }) {
  const tone = phaseTone(phase);
  return <span className={`inline-block size-1.5 shrink-0 rounded-full ${DOT_CLASS[tone]} ${tone === 'warn' ? 'animate-pulse' : ''}`} aria-hidden />;
}

function useSecondsUntil(ms: number | null): number | null {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (ms === null) return;
    const t = setInterval(() => setNow(Date.now()), 250);
    return () => clearInterval(t);
  }, [ms]);
  return ms === null ? null : Math.max(0, Math.ceil((ms - now) / 1000));
}

/** Pi address, token, connect/disconnect, and what the connection is doing. */
export function ConnectionBar() {
  const connection = useStationStore((s) => s.connection);
  const phase = useStationStore((s) => s.phase);
  const info = useStationStore((s) => s.phaseInfo);
  const server = useStationStore((s) => s.server);
  const device = useStationStore((s) => s.device);
  const status = useStationStore((s) => s.status);
  const connect = useStationStore((s) => s.connect);
  const disconnect = useStationStore((s) => s.disconnect);
  const retryNow = useStationStore((s) => s.retryNow);

  const [host, setHost] = useState(() => connectionHostLabel(connection));
  const [port, setPort] = useState(String(connection.port));
  const [token, setToken] = useState(connection.token);
  const [formError, setFormError] = useState<string | null>(null);
  useEffect(() => {
    setHost(connectionHostLabel(connection));
    setPort(String(connection.port));
    setToken(connection.token);
  }, [connection.host, connection.secure, connection.port, connection.token]);

  const active = phase !== 'idle';
  const retryIn = useSecondsUntil(phase === 'reconnecting' ? info.retryAtMs : null);
  const tone = phaseTone(phase);

  const submit = (e: FormEvent) => {
    e.preventDefault();
    const portNum = Number(port);
    // The typed host alone decides https: no scheme means plain ws://.
    const err = connect({ host, port: Number.isFinite(portNum) ? Math.round(portNum) : NaN, token, secure: false });
    setFormError(err);
  };

  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-2 bg-panel px-3 py-2">
      <form onSubmit={submit} className="flex flex-wrap items-center gap-1.5" aria-label="Station connection">
        <RadioTower className="size-3.5 text-accent" aria-hidden />
        <label htmlFor="station-host" className="text-[11px] uppercase tracking-[0.12em] text-muted">
          Station
        </label>
        <input
          id="station-host"
          value={host}
          onChange={(e) => setHost(e.target.value)}
          placeholder="raspberrypi.local"
          spellCheck={false}
          autoCapitalize="off"
          className={`${controlClass} w-44`}
        />
        <span className="text-faint">:</span>
        <input
          aria-label="Port"
          value={port}
          onChange={(e) => setPort(e.target.value)}
          inputMode="numeric"
          className={`${controlClass} w-16`}
        />
        <input
          aria-label="Token (optional)"
          type="password"
          value={token}
          onChange={(e) => setToken(e.target.value)}
          placeholder="token (optional)"
          autoComplete="off"
          className={`${controlClass} w-36`}
        />
        <button type="submit" className={`${buttonClass} flex items-center gap-1 border-line-strong`}>
          <Plug className="size-3" aria-hidden />
          {active ? 'Reconnect' : 'Connect'}
        </button>
        {active && (
          <button type="button" onClick={disconnect} className={`${buttonClass} flex items-center gap-1`}>
            <Unplug className="size-3" aria-hidden />
            Disconnect
          </button>
        )}
      </form>

      <div className="flex min-w-0 flex-1 items-center gap-2 text-[12px]" role="status" aria-live="polite">
        {phase === 'connecting' || (phase === 'reconnecting' && retryIn === null) ? (
          <Loader2 className={`size-3.5 animate-spin ${TONE_CLASS[tone]}`} aria-hidden />
        ) : (
          <PhaseDot phase={phase} />
        )}
        <span className={TONE_CLASS[tone]} data-testid="station-phase">
          {PHASE_LABEL[phase]}
          {phase === 'reconnecting' && retryIn !== null && ` in ${retryIn} s`}
          {phase === 'reconnecting' && info.attempt > 1 && ` (attempt ${info.attempt})`}
        </span>
        {phase === 'reconnecting' && retryIn !== null && (
          <button type="button" onClick={retryNow} className="flex items-center gap-1 text-[11px] text-muted hover:text-ink">
            <RefreshCw className="size-3" aria-hidden /> Retry now
          </button>
        )}
        {(formError || info.detail) && (
          <span className="min-w-0 truncate text-[11px] text-muted" title={formError ?? info.detail ?? ''}>
            {formError ?? info.detail}
          </span>
        )}
        {phase === 'connected' && device && (
          <span className="ml-auto flex min-w-0 items-center gap-2 truncate font-mono text-[11px] text-muted">
            {device.connected ? (
              <>
                <PlugZap className={`size-3 ${status?.streaming ? 'text-ok' : 'text-warn'}`} aria-hidden />
                <span className="truncate">
                  {device.name} · {device.tuner}
                </span>
                {device.simulated && <span className="border border-warn/50 px-1 text-[10px] uppercase tracking-wider text-warn">Simulated</span>}
                {!status?.streaming && <span className="text-warn">no samples</span>}
              </>
            ) : (
              <span className="text-danger">SDR not available: {device.error ?? 'unknown error'}</span>
            )}
            {status && status.clients > 1 && <span className="text-faint">· {status.clients} clients</span>}
            {server && <span className="hidden text-faint xl:inline">· {server}</span>}
          </span>
        )}
      </div>
    </div>
  );
}
