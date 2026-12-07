import { ChevronLeft, ChevronRight, Download, ExternalLink, FileText, Image as ImageIcon, Loader2, RefreshCw, Trash2, X } from 'lucide-react';
import { useEffect, useState } from 'react';
import {
  decodeFileUrl,
  imageLabel,
  pipelineLabel,
  recordingStartMs,
  type DecodeJob,
  type DecodeResult,
  type DecodeStatus,
} from '../../services/station/decode';
import type { StationAddress } from '../../services/station/protocol';
import { currentStationAddress, useStationStore } from '../../stores/station-store';
import { formatLocal, formatUtc } from '../../utils/format';
import { Panel } from '../layout/Panel';
import { ConfirmButton, buttonClass } from './controls';
import { formatElapsed } from './spectrum-layout';

const THUMBS_SHOWN = 6;
const STATUS: Record<DecodeStatus, { label: string; className: string }> = {
  queued: { label: 'Queued', className: 'text-muted' },
  running: { label: 'Decoding', className: 'text-accent' },
  succeeded: { label: 'Decoded', className: 'text-ok' },
  failed: { label: 'Failed', className: 'text-danger' },
  interrupted: { label: 'Interrupted', className: 'text-warn' },
};

interface Viewing {
  decode: DecodeResult;
  index: number;
}

/** Full-size image over the page, with download. Arrow keys move through the pass's images; Escape closes. */
function ImageViewer({ viewing, address, onMove, onClose }: { viewing: Viewing; address: StationAddress; onMove: (index: number) => void; onClose: () => void }) {
  const { decode, index } = viewing;
  const count = decode.images.length;
  const path = decode.images[index]!;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
      if (e.key === 'ArrowRight' && count > 1) onMove((index + 1) % count);
      if (e.key === 'ArrowLeft' && count > 1) onMove((index - 1 + count) % count);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [index, count, onMove, onClose]);
  const title = decode.satelliteName ?? decode.name;
  return (
    <div
      className="fixed inset-0 z-50 flex flex-col bg-base/95"
      role="dialog"
      aria-modal="true"
      aria-label={`${title}: ${imageLabel(path)}`}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
      data-testid="decode-viewer"
    >
      <div className="flex items-center gap-2 border-b border-line bg-panel px-3 py-1.5 text-[12px]">
        <span className="text-ink">{title}</span>
        <span className="min-w-0 truncate font-mono text-[11px] text-muted" title={path}>{path}</span>
        <span className="font-mono text-[11px] text-faint">{index + 1} / {count}</span>
        <div className="ml-auto flex items-center gap-1">
          <a href={decodeFileUrl(address, decode.id, path, true)} className={`${buttonClass} flex items-center gap-1`} title={`Download ${imageLabel(path)}`}>
            <Download className="size-3" aria-hidden /> Download
          </a>
          <a href={decodeFileUrl(address, decode.id, path)} target="_blank" rel="noreferrer" className={`${buttonClass} flex items-center gap-1`} title="Open in a new tab">
            <ExternalLink className="size-3" aria-hidden />
          </a>
          <button type="button" onClick={onClose} className={buttonClass} aria-label="Close" autoFocus>
            <X className="size-3.5" aria-hidden />
          </button>
        </div>
      </div>
      <div className="relative flex min-h-0 flex-1 items-center justify-center p-3" onClick={(e) => e.target === e.currentTarget && onClose()}>
        {count > 1 && (
          <button type="button" onClick={() => onMove((index - 1 + count) % count)} className="absolute left-2 border border-line bg-panel/80 p-1.5 text-muted hover:text-ink" aria-label="Previous image">
            <ChevronLeft className="size-5" aria-hidden />
          </button>
        )}
        <img src={decodeFileUrl(address, decode.id, path)} alt={imageLabel(path)} className="max-h-full max-w-full object-contain" />
        {count > 1 && (
          <button type="button" onClick={() => onMove((index + 1) % count)} className="absolute right-2 border border-line bg-panel/80 p-1.5 text-muted hover:text-ink" aria-label="Next image">
            <ChevronRight className="size-5" aria-hidden />
          </button>
        )}
      </div>
    </div>
  );
}

function JobLine({ job, running, connected }: { job: DecodeJob; running: boolean; connected: boolean }) {
  const cancel = useStationStore((s) => s.cancelDecode);
  const pipelines = useStationStore((s) => s.decode?.pipelines ?? []);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!running) return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [running]);
  return (
    <li className="flex flex-wrap items-center gap-x-3 gap-y-1" data-testid={running ? 'decode-running' : 'decode-queued'}>
      {running ? <Loader2 className="size-3 animate-spin text-accent" aria-hidden /> : <span className="w-3" />}
      <span className={running ? 'text-accent' : 'text-muted'}>{running ? 'Decoding' : 'Queued'}</span>
      <span className="text-ink">{job.satelliteName ?? 'Manual recording'}</span>
      <span className="min-w-0 truncate font-mono text-[11px] text-faint" title={job.name}>{job.name}</span>
      <span className="text-muted">{pipelineLabel(job.pipeline, pipelines)}</span>
      {running && job.startedAtMs !== null && <span className="font-mono tabular text-faint">{formatElapsed(Math.max(0, (now - job.startedAtMs) / 1000))}</span>}
      <ConfirmButton
        label="Cancel"
        confirmLabel="Cancel decode?"
        title={running ? 'Stop SatDump. The raw file stays.' : 'Remove from the queue. The raw file stays.'}
        disabled={!connected}
        onConfirm={() => void cancel(job.name)}
        className="ml-auto"
      />
    </li>
  );
}

function DecodeCard({ decode, address, connected, onView }: { decode: DecodeResult; address: StationAddress | null; connected: boolean; onView: (index: number) => void }) {
  const remove = useStationStore((s) => s.deleteDecode);
  const pipelines = useStationStore((s) => s.decode?.pipelines ?? []);
  const [all, setAll] = useState(false);
  const status = STATUS[decode.status];
  const startMs = recordingStartMs(decode.name);
  const shown = all ? decode.images : decode.images.slice(0, THUMBS_SHOWN);
  return (
    <li className="border-b border-line/60 px-3 py-2" data-testid="decode-entry" data-status={decode.status}>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[12px]">
        <span className="text-ink">{decode.satelliteName ?? 'Manual recording'}</span>
        {startMs !== null && <span className="font-mono tabular text-muted" title={formatUtc(startMs)}>{formatLocal(startMs)}</span>}
        <span className="text-muted">{pipelineLabel(decode.pipeline, pipelines)}</span>
        <span className={status.className}>
          {status.label}
          {decode.status === 'succeeded' && ` · ${decode.images.length} image${decode.images.length === 1 ? '' : 's'}`}
          {decode.error && decode.status !== 'succeeded' && <span className="text-[11px]">: {decode.error}</span>}
        </span>
        {decode.status === 'succeeded' && (
          <span className="text-[11px] text-faint">{decode.rawDeleted ? 'raw file deleted' : 'raw file kept'}</span>
        )}
        <div className="ml-auto flex items-center gap-1">
          {address && decode.hasLog && (
            <a href={decodeFileUrl(address, decode.id, 'satdump.log')} target="_blank" rel="noreferrer" className={`${buttonClass} flex items-center gap-1`} title="SatDump's output">
              <FileText className="size-3" aria-hidden /> Log
            </a>
          )}
          <ConfirmButton
            label={<Trash2 className="size-3" aria-label="Delete images" />}
            confirmLabel="Delete images?"
            title={`Delete the images of ${decode.name} from the station. The recording is not touched.`}
            disabled={!connected || decode.status === 'running' || decode.status === 'queued'}
            onConfirm={() => void remove(decode.id)}
          />
        </div>
      </div>
      {shown.length > 0 && address && (
        <div className="mt-2 flex flex-wrap gap-2">
          {shown.map((path, i) => (
            <button
              key={path}
              type="button"
              onClick={() => onView(i)}
              className="group flex w-32 flex-col border border-line bg-base text-left hover:border-accent"
              title={`${path}: click to view full size`}
              data-testid="decode-thumbnail"
            >
              <img src={decodeFileUrl(address, decode.id, path)} alt={imageLabel(path)} loading="lazy" decoding="async" className="h-24 w-full object-cover" />
              <span className="truncate px-1 py-0.5 font-mono text-[10px] text-faint group-hover:text-ink">{imageLabel(path)}</span>
            </button>
          ))}
          {decode.images.length > THUMBS_SHOWN && (
            <button type="button" onClick={() => setAll(!all)} className={`${buttonClass} self-center`}>
              {all ? 'Show fewer' : `Show all ${decode.images.length}`}
            </button>
          )}
        </div>
      )}
      {decode.status === 'failed' && decode.logTail.length > 0 && (
        <details className="mt-1.5 text-[11px]">
          <summary className="cursor-pointer text-faint">End of SatDump's output</summary>
          <pre className="mt-1 max-h-48 overflow-auto border border-line bg-base px-2 py-1 font-mono text-[11px] text-muted">{decode.logTail.join('\n')}</pre>
        </details>
      )}
    </li>
  );
}

/** Passes decoded on the station by SatDump: the queue, the images, and what failed. */
export function DecodesPanel() {
  const decode = useStationStore((s) => s.decode);
  const decodes = useStationStore((s) => s.decodes);
  const state = useStationStore((s) => s.decodesState);
  const error = useStationStore((s) => s.decodesError);
  const connected = useStationStore((s) => s.phase === 'connected');
  const refresh = useStationStore((s) => s.refreshDecodes);
  const [viewing, setViewing] = useState<Viewing | null>(null);
  const address = currentStationAddress();

  if (!decode) {
    return (
      <Panel title="Decoded passes" icon={ImageIcon}>
        <p className="px-3 py-3 text-[12px] text-faint">This station cannot decode passes. Update the station service on the Pi.</p>
      </Panel>
    );
  }
  // Only finished decodes here; the queue is shown above them.
  const finished = decodes.filter((d) => d.status !== 'queued' && d.status !== 'running');
  return (
    <Panel
      title="Decoded passes"
      icon={ImageIcon}
      actions={
        <>
          <span className={`text-[11px] ${decode.available ? 'text-faint' : 'text-warn'}`} title={decode.satdump ?? decode.error ?? undefined} data-testid="satdump-status">
            {decode.available ? 'SatDump ready' : 'SatDump not installed'}
          </span>
          <button type="button" onClick={() => void refresh()} disabled={!connected} className={`${buttonClass} flex items-center gap-1`} aria-label="Refresh decoded passes">
            <RefreshCw className={`size-3 ${state === 'loading' ? 'animate-spin' : ''}`} aria-hidden />
          </button>
        </>
      }
    >
      {!decode.available && (
        <p className="border-b border-line px-3 py-2 text-[12px] text-warn" role="status">
          {decode.error}
        </p>
      )}
      {error && <p className="px-3 py-2 text-[12px] text-danger">Could not list decoded passes: {error}</p>}
      {(decode.running || decode.queue.length > 0) && (
        <ul className="space-y-1 border-b border-line px-3 py-2 text-[12px]">
          {decode.running && <JobLine job={decode.running} running connected={connected} />}
          {decode.queue.map((j) => <JobLine key={j.name} job={j} running={false} connected={connected} />)}
        </ul>
      )}
      {finished.length === 0 ? (
        <p className="px-3 py-3 text-[12px] text-faint">
          {state === 'loading'
            ? 'Loading…'
            : 'No decoded passes yet. Passes of satellites with a SatDump pipeline are decoded after they are recorded; any recording can be decoded from the list below.'}
        </p>
      ) : (
        <ul data-testid="decodes-list">
          {finished.map((d) => (
            <DecodeCard key={d.id} decode={d} address={address} connected={connected} onView={(index) => setViewing({ decode: d, index })} />
          ))}
        </ul>
      )}
      {viewing && address && (
        <ImageViewer viewing={viewing} address={address} onMove={(index) => setViewing({ ...viewing, index })} onClose={() => setViewing(null)} />
      )}
    </Panel>
  );
}
