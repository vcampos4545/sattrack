import { Download, FileJson, FolderOpen, Loader2, RefreshCw, Trash2 } from 'lucide-react';
import { recordingDownloadUrl, type RecordingEntry } from '../../services/station/protocol';
import { currentStationAddress, useStationStore } from '../../stores/station-store';
import { formatLocal, formatUtc } from '../../utils/format';
import { Panel } from '../layout/Panel';
import { ConfirmButton, buttonClass } from './controls';
import { formatBytes, formatElapsed, formatMHz, formatRate } from './spectrum-layout';

function duration(r: RecordingEntry): string {
  if (r.sampleCount !== null && r.sampleRateHz) return formatElapsed(r.sampleCount / r.sampleRateHz);
  if (r.start && r.end) return formatElapsed((Date.parse(r.end) - Date.parse(r.start)) / 1000);
  return '--';
}

/** Recordings stored on the station, with metadata, download and delete. */
export function RecordingsList() {
  const recordings = useStationStore((s) => s.recordings);
  const state = useStationStore((s) => s.recordingsState);
  const error = useStationStore((s) => s.recordingsError);
  const phase = useStationStore((s) => s.phase);
  const disk = useStationStore((s) => s.status?.disk ?? null);
  const refresh = useStationStore((s) => s.refreshRecordings);
  const remove = useStationStore((s) => s.deleteRecording);
  const address = currentStationAddress();
  const connected = phase === 'connected';

  return (
    <Panel
      title="Recordings on the station"
      icon={FolderOpen}
      actions={
        <>
          {disk && <span className="font-mono text-[10px] text-faint" title={disk.path}>{disk.path}</span>}
          <button type="button" onClick={() => void refresh()} disabled={!connected} className={`${buttonClass} flex items-center gap-1`} aria-label="Refresh recordings">
            <RefreshCw className={`size-3 ${state === 'loading' ? 'animate-spin' : ''}`} aria-hidden />
          </button>
        </>
      }
    >
      {error && <p className="px-3 py-2 text-[12px] text-danger">Could not list recordings: {error}</p>}
      {state === 'loading' && recordings.length === 0 ? (
        <p className="flex items-center gap-2 px-3 py-3 text-[12px] text-muted">
          <Loader2 className="size-3.5 animate-spin" aria-hidden /> Loading…
        </p>
      ) : recordings.length === 0 ? (
        <p className="px-3 py-3 text-[12px] text-faint">{connected ? 'No recordings yet.' : 'Connect to the station to see its recordings.'}</p>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full min-w-[1000px] text-left text-[12px]" data-testid="recordings-table">
            <thead className="text-[10px] uppercase tracking-[0.12em] text-faint">
              <tr className="border-b border-line">
                <th className="px-3 py-1.5 font-medium">Start (local)</th>
                <th className="px-2 py-1.5 font-medium">Source</th>
                <th className="px-2 py-1.5 font-medium">Frequency</th>
                <th className="px-2 py-1.5 font-medium">Rate</th>
                <th className="px-2 py-1.5 font-medium">Format</th>
                <th className="px-2 py-1.5 font-medium">Gain</th>
                <th className="px-2 py-1.5 text-right font-medium">Duration</th>
                <th className="px-2 py-1.5 text-right font-medium">Size</th>
                <th className="px-2 py-1.5 font-medium">Notes</th>
                <th className="px-3 py-1.5" />
              </tr>
            </thead>
            <tbody className="font-mono tabular">
              {recordings.map((r) => {
                const startMs = r.start ? Date.parse(r.start) : Number.NaN;
                const notes = [
                  r.active && 'recording now',
                  r.stopReason && r.stopReason !== 'stopped by user' && r.stopReason !== 'end of pass' && r.stopReason,
                  r.droppedSamples > 0 && `${r.droppedSamples.toLocaleString()} samples dropped`,
                  r.retunes > 0 && `retuned ${r.retunes}×`,
                  r.missingData && 'data file missing',
                  !r.metaName && 'no metadata',
                ].filter(Boolean) as string[];
                return (
                  <tr key={r.name} className="border-b border-line/60 hover:bg-panel-raised" title={r.name}>
                    <td className="px-3 py-1.5 whitespace-nowrap" title={Number.isFinite(startMs) ? formatUtc(startMs) : undefined}>
                      {Number.isFinite(startMs) ? formatLocal(startMs) : '--'}
                    </td>
                    <td className="px-2 py-1.5 whitespace-nowrap">
                      {r.pass ? (
                        <span title={`Automatic recording of NORAD ${r.pass.noradId}${r.pass.aosMs !== null && r.pass.losMs !== null ? `, AOS ${formatUtc(r.pass.aosMs)}, LOS ${formatUtc(r.pass.losMs)}` : ''}`}>
                          <span className="border border-accent/50 px-1 font-sans text-[10px] text-accent">Auto</span> {r.pass.satelliteName}
                          {r.pass.maxElevationDeg !== null && <span className="text-faint"> {Math.round(r.pass.maxElevationDeg)}°</span>}
                        </span>
                      ) : (
                        <span className="font-sans text-faint">Manual</span>
                      )}
                    </td>
                    <td className="px-2 py-1.5 whitespace-nowrap">{r.centerFreqHz !== null ? `${formatMHz(r.centerFreqHz, 4)} MHz` : '--'}</td>
                    <td className="px-2 py-1.5 whitespace-nowrap">{r.sampleRateHz ? formatRate(r.sampleRateHz) : '--'}</td>
                    <td className="px-2 py-1.5">{r.format ?? '--'}</td>
                    <td className="px-2 py-1.5 whitespace-nowrap">{r.gainMode === 'auto' ? 'AGC' : r.gainDb !== null ? `${r.gainDb} dB` : '--'}</td>
                    <td className="px-2 py-1.5 text-right">{duration(r)}</td>
                    <td className="px-2 py-1.5 text-right whitespace-nowrap">{r.sizeBytes !== null ? formatBytes(r.sizeBytes) : '--'}</td>
                    <td className={`px-2 py-1.5 font-sans text-[11px] ${r.active ? 'text-danger' : notes.length ? 'text-warn' : 'text-faint'}`}>{notes.join(' · ')}</td>
                    <td className="px-3 py-1.5">
                      <div className="flex justify-end gap-1 font-sans">
                        {address && !r.active && !r.missingData && (
                          <a href={recordingDownloadUrl(address, r.name)} download={r.name} className={`${buttonClass} flex items-center gap-1`} title={`Download ${r.name}`}>
                            <Download className="size-3" aria-hidden /> Data
                          </a>
                        )}
                        {address && r.metaName && (
                          <a href={recordingDownloadUrl(address, r.name, true)} download={r.metaName} className={`${buttonClass} flex items-center gap-1`} title={`Download ${r.metaName}`}>
                            <FileJson className="size-3" aria-hidden /> Meta
                          </a>
                        )}
                        <ConfirmButton
                          label={<Trash2 className="size-3" aria-label="Delete" />}
                          confirmLabel="Delete?"
                          title={r.active ? 'Stop the recording before deleting it' : `Delete ${r.name} from the station`}
                          disabled={!connected || r.active}
                          onConfirm={() => void remove(r.name)}
                        />
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </Panel>
  );
}
