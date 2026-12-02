import { Play, Square, Volume2, VolumeX } from 'lucide-react';
import { useEffect, useState } from 'react';
import type { DemodModeInfo } from '../../services/station/protocol';
import { useStationAudioStore, type PlaybackState } from '../../stores/station-audio-store';
import { useStationStore } from '../../stores/station-store';
import { CommitInput, Row, Section, buttonClass, controlClass } from './controls';
import { clampVfo, formatMHz, parseBandwidthInput, parseFrequencyInput } from './spectrum-layout';

const PLAYBACK_LABEL: Record<PlaybackState, string> = {
  stopped: 'Stopped',
  starting: 'Starting',
  buffering: 'Buffering',
  playing: 'Playing',
  blocked: 'Paused by the browser',
};
const PLAYBACK_CLASS: Record<PlaybackState, string> = {
  stopped: 'text-faint',
  starting: 'text-warn',
  buffering: 'text-warn',
  playing: 'text-ok',
  blocked: 'text-danger',
};

/** Filter widths worth one click. 36 kHz fits NOAA APT (17 kHz deviation). */
const BANDWIDTH_PRESETS_HZ: Record<DemodModeInfo['id'], number[]> = {
  wfm: [120_000, 150_000, 180_000, 200_000],
  nfm: [8_000, 12_500, 25_000, 36_000],
};
const MODE_SHORT: Record<DemodModeInfo['id'], string> = { wfm: 'WFM', nfm: 'NFM' };
const DEFAULT_SQUELCH_DB = -50;
const formatKHz = (hz: number) => `${+(hz / 1e3).toFixed(3)}`;

/** FM listening: what to demodulate (shared by all browsers) and this browser's playback. */
export function AudioSection() {
  const settings = useStationStore((s) => s.settings);
  const caps = useStationStore((s) => s.capabilities?.audio ?? null);
  const connected = useStationStore((s) => s.phase === 'connected');
  const deviceReady = useStationStore((s) => s.device?.connected === true);
  const dropped = useStationStore((s) => s.status?.audioDroppedSamples ?? 0);
  const update = useStationStore((s) => s.updateSettings);
  const volume = useStationStore((s) => s.display.audioVolume);
  const muted = useStationStore((s) => s.display.audioMuted);
  const setDisplay = useStationStore((s) => s.setDisplay);
  const audio = useStationAudioStore();

  if (!settings) return null;
  if (!caps) {
    return (
      <Section title="Listen (FM)">
        <p className="text-[11px] text-faint">This station does not send audio. Update the station service on the Pi.</p>
      </Section>
    );
  }

  const disabled = !connected;
  const mode = caps.modes.find((m) => m.id === settings.demodMode) ?? caps.modes[0]!;
  const [bwMin, bwMax] = mode.bandwidthRangeHz;
  const active = audio.playback !== 'stopped';
  const setVfo = (hz: number) => void update({ vfoFreqHz: clampVfo(hz, settings.centerFreqHz, settings.sampleRateHz, settings.demodBandwidthHz) });
  const stats = audio.stats;

  return (
    <Section
      title="Listen (FM)"
      aside={
        <span className={`text-[11px] ${PLAYBACK_CLASS[audio.playback]}`} data-testid="audio-state" role="status">
          {PLAYBACK_LABEL[audio.playback]}
          {audio.playback === 'playing' && audio.squelched && ' (squelched)'}
        </span>
      }
    >
      <div className="flex items-center gap-1.5">
        {active ? (
          <button
            type="button"
            onClick={audio.stop}
            className="flex items-center gap-1.5 border border-accent bg-accent/10 px-2.5 py-1 text-[12px] text-accent hover:bg-accent/20"
          >
            <Square className="size-3 fill-current" aria-hidden /> Stop audio
          </button>
        ) : (
          <button
            type="button"
            onClick={() => void audio.play()}
            disabled={disabled || !deviceReady}
            className="flex items-center gap-1.5 border border-line-strong px-2.5 py-1 text-[12px] hover:border-accent hover:text-accent disabled:cursor-not-allowed disabled:opacity-40"
          >
            <Play className="size-3 fill-current" aria-hidden /> Play audio
          </button>
        )}
        {audio.playback === 'blocked' && (
          <button type="button" onClick={audio.resume} className={`${buttonClass} py-1 text-[12px] text-warn`}>
            Resume
          </button>
        )}
        <button
          type="button"
          onClick={() => setDisplay({ audioMuted: !muted })}
          aria-pressed={muted}
          aria-label="Mute"
          title={muted ? 'Unmute' : 'Mute'}
          className={`ml-auto border p-1 hover:border-line-strong ${muted ? 'border-warn text-warn' : 'border-line text-muted'}`}
        >
          {muted ? <VolumeX className="size-3.5" aria-hidden /> : <Volume2 className="size-3.5" aria-hidden />}
        </button>
        <input
          type="range"
          aria-label="Volume"
          min={0}
          max={100}
          value={Math.round(volume * 100)}
          onChange={(e) => setDisplay({ audioVolume: Number(e.target.value) / 100, audioMuted: false })}
          className={`w-24 accent-[#4cc2ff] ${muted ? 'opacity-40' : ''}`}
        />
      </div>
      {audio.error && (
        <p className="text-[11px] text-danger" role="alert">
          {audio.error}
        </p>
      )}
      <Row label="Listen at" htmlFor="vfo" hint="Frequency to demodulate, anywhere in the received band. Click the spectrum to set it.">
        <button
          type="button"
          disabled={disabled || settings.vfoFreqHz === settings.centerFreqHz}
          onClick={() => void update({ centerFreqHz: settings.vfoFreqHz })}
          className={buttonClass}
          title="Tune the receiver so the listening frequency is in the middle"
        >
          Center
        </button>
        <CommitInput
          id="vfo"
          ariaLabel="Listening frequency, MHz"
          value={settings.vfoFreqHz}
          format={(v) => formatMHz(v, 6)}
          parse={(t) => {
            const hz = parseFrequencyInput(t);
            return hz !== null && Math.abs(hz - settings.centerFreqHz) <= settings.sampleRateHz / 2 ? hz : null;
          }}
          onCommit={setVfo}
          disabled={disabled}
          className="w-28 text-right text-warn"
        />
        <span className="text-[11px] text-faint">MHz</span>
      </Row>
      <Row label="Mode" hint="Wideband for broadcast stations (75 µs de-emphasis, mono); narrowband for NOAA APT, weather radio and ham">
        <div className="flex border border-line" role="group" aria-label="FM mode">
          {caps.modes.map((m) => (
            <button
              key={m.id}
              type="button"
              disabled={disabled}
              aria-pressed={m.id === settings.demodMode}
              title={m.label}
              onClick={() => void update({ demodMode: m.id })}
              className={`px-2 py-0.5 text-[11px] disabled:opacity-40 ${m.id === settings.demodMode ? 'bg-panel-raised text-ink' : 'text-faint hover:text-ink'}`}
            >
              {MODE_SHORT[m.id]}
            </button>
          ))}
        </div>
      </Row>
      <Row label="Bandwidth" htmlFor="demod-bw" hint={`Channel filter, ${formatKHz(bwMin)} to ${formatKHz(bwMax)} kHz. Default ${formatKHz(mode.defaultBandwidthHz)} kHz.`}>
        <CommitInput
          id="demod-bw"
          ariaLabel="Filter bandwidth, kHz"
          value={settings.demodBandwidthHz}
          format={formatKHz}
          parse={(t) => {
            const hz = parseBandwidthInput(t);
            return hz !== null && hz >= bwMin && hz <= bwMax ? hz : null;
          }}
          onCommit={(hz) => void update({ demodBandwidthHz: hz })}
          disabled={disabled}
          className="w-16 text-right"
        />
        <span className="text-[11px] text-faint">kHz</span>
      </Row>
      <div className="flex justify-end gap-1">
        {BANDWIDTH_PRESETS_HZ[mode.id]
          .filter((hz) => hz >= bwMin && hz <= bwMax)
          .map((hz) => (
            <button
              key={hz}
              type="button"
              disabled={disabled}
              onClick={() => void update({ demodBandwidthHz: hz })}
              aria-label={`Bandwidth ${formatKHz(hz)} kHz`}
              className={`${buttonClass} font-mono ${settings.demodBandwidthHz === hz ? 'border-accent text-accent' : ''}`}
            >
              {formatKHz(hz)}
            </button>
          ))}
      </div>
      <SquelchRow disabled={disabled} range={caps.squelchRangeDb} squelchDb={settings.squelchDb} levelDb={audio.levelDb} />
      {active && (
        <p className="font-mono text-[10px] text-faint tabular" data-testid="audio-stats">
          Buffer {stats ? `${Math.round(stats.bufferedS * 1000)} of ${Math.round(stats.targetS * 1000)} ms` : '--'}
          {` · underruns ${stats?.underruns ?? 0}`}
          {audio.lostFrames > 0 && ` · lost ${audio.lostFrames}`}
          {stats && stats.discardedS > 0 && ` · skipped ${stats.discardedS.toFixed(1)} s`}
          {dropped > 0 && <span className="text-warn"> · station behind</span>}
        </p>
      )}
    </Section>
  );
}

function SquelchRow({ disabled, range, squelchDb, levelDb }: { disabled: boolean; range: [number, number]; squelchDb: number | null; levelDb: number | null }) {
  const update = useStationStore((s) => s.updateSettings);
  const [draft, setDraft] = useState<number | null>(null);
  useEffect(() => setDraft(null), [squelchDb]);
  const on = squelchDb !== null;
  const shown = draft ?? squelchDb ?? DEFAULT_SQUELCH_DB;
  const commit = () => draft !== null && void update({ squelchDb: draft });
  return (
    <>
      <Row label="Squelch" hint="Silence the audio while the level in the filter is under the threshold. Shared by all browsers.">
        <span className="font-mono text-[11px] text-faint tabular" data-testid="audio-level">
          level {levelDb === null ? '--' : levelDb.toFixed(0)} dB
        </span>
        <button
          type="button"
          role="switch"
          aria-checked={on}
          aria-label="Squelch"
          disabled={disabled}
          onClick={() => void update({ squelchDb: on ? null : shown })}
          className={`${buttonClass} w-12 ${on ? 'border-accent text-accent' : ''}`}
        >
          {on ? 'On' : 'Off'}
        </button>
      </Row>
      {on && (
        <div className="flex items-center gap-2">
          <input
            type="range"
            aria-label="Squelch threshold"
            min={range[0]}
            max={range[1]}
            step={1}
            value={shown}
            disabled={disabled}
            onChange={(e) => setDraft(Number(e.target.value))}
            onPointerUp={commit}
            onKeyUp={commit}
            className="min-w-0 flex-1 accent-[#4cc2ff] disabled:opacity-40"
          />
          <span className={`${controlClass} border-transparent px-0 text-right`}>{shown.toFixed(0)} dB</span>
        </div>
      )}
    </>
  );
}
