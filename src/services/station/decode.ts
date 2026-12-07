/**
 * Decoding on the station (see station/PROTOCOL.md, "Decoding on the
 * station"): SatDump runs on the Pi after a pass, and its images are listed
 * and served by the station. Types, parsing and URLs. Pure functions, no I/O.
 */
import { stationHttpBase, type StationAddress } from './protocol';

export interface DecodePipeline {
  id: string;
  label: string;
}

/** A queued or running SatDump job. */
export interface DecodeJob {
  id: string;
  /** The recording's data file. */
  name: string;
  pipeline: string;
  format: string;
  sampleRateHz: number | null;
  centerFreqHz: number | null;
  /** Queued by the schedule after a pass. */
  automatic: boolean;
  queuedAtMs: number | null;
  /** Set while it runs. */
  startedAtMs: number | null;
  satelliteName: string | null;
  noradId: number | null;
}

/** The station's decoder: whether SatDump is there, and its queue. */
export interface DecodeState {
  available: boolean;
  /** Path of the SatDump binary, when found. */
  satdump: string | null;
  /** Why decoding is off (SatDump missing). */
  error: string | null;
  running: DecodeJob | null;
  queue: DecodeJob[];
  pipelines: DecodePipeline[];
}

export type DecodeStatus = 'queued' | 'running' | 'succeeded' | 'failed' | 'interrupted';

/** One entry of GET /api/decodes. */
export interface DecodeResult {
  id: string;
  name: string;
  pipeline: string;
  status: DecodeStatus;
  automatic: boolean;
  satelliteName: string | null;
  noradId: number | null;
  sampleRateHz: number | null;
  centerFreqHz: number | null;
  startedAtMs: number | null;
  finishedAtMs: number | null;
  exitCode: number | null;
  error: string | null;
  /** Paths relative to the decode, composites first. */
  images: string[];
  rawDeleted: boolean;
  logTail: string[];
  hasLog: boolean;
}

/** What the recordings list says about a recording's decode. */
export interface RecordingDecode {
  id: string;
  status: DecodeStatus;
  pipeline: string | null;
  images: number;
  rawDeleted: boolean;
  error: string | null;
}

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);
const time = (v: unknown): number | null => {
  const ms = typeof v === 'string' ? Date.parse(v) : Number.NaN;
  return Number.isNaN(ms) ? null : ms;
};
const STATUSES: DecodeStatus[] = ['queued', 'running', 'succeeded', 'failed', 'interrupted'];
const status = (v: unknown): DecodeStatus => (STATUSES.includes(v as DecodeStatus) ? (v as DecodeStatus) : 'failed');
const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);

function parseJob(v: unknown): DecodeJob | null {
  if (!isObj(v)) return null;
  const id = str(v.id);
  const name = str(v.name);
  const pipeline = str(v.pipeline);
  if (id === null || name === null || pipeline === null) return null;
  return {
    id,
    name,
    pipeline,
    format: str(v.format) ?? '',
    sampleRateHz: num(v.sample_rate_hz),
    centerFreqHz: num(v.center_freq_hz),
    automatic: v.automatic === true,
    queuedAtMs: time(v.queued_at),
    startedAtMs: time(v.started_at),
    satelliteName: str(v.satellite_name),
    noradId: num(v.norad_id),
  };
}

/** Null when absent: the station is older and does not decode. */
export function parseDecodeState(v: unknown): DecodeState | null {
  if (!isObj(v) || typeof v.available !== 'boolean') return null;
  return {
    available: v.available,
    satdump: str(v.satdump),
    error: str(v.error),
    running: parseJob(v.running),
    queue: Array.isArray(v.queue) ? v.queue.map(parseJob).filter((j): j is DecodeJob => j !== null) : [],
    pipelines: Array.isArray(v.pipelines)
      ? v.pipelines.flatMap((p): DecodePipeline[] => (isObj(p) && str(p.id) ? [{ id: p.id as string, label: str(p.label) ?? (p.id as string) }] : []))
      : [],
  };
}

export function parseDecodeResult(v: unknown): DecodeResult | null {
  if (!isObj(v)) return null;
  const id = str(v.id);
  const name = str(v.name);
  if (id === null || name === null) return null;
  return {
    id,
    name,
    pipeline: str(v.pipeline) ?? '',
    status: status(v.status),
    automatic: v.automatic === true,
    satelliteName: str(v.satellite_name),
    noradId: num(v.norad_id),
    sampleRateHz: num(v.sample_rate_hz),
    centerFreqHz: num(v.center_freq_hz),
    startedAtMs: time(v.started_at),
    finishedAtMs: time(v.finished_at),
    exitCode: num(v.exit_code),
    error: str(v.error),
    images: strings(v.images),
    rawDeleted: v.raw_deleted === true,
    logTail: strings(v.log_tail),
    hasLog: v.has_log === true,
  };
}

export function parseDecodeList(v: unknown): DecodeResult[] | null {
  if (!isObj(v) || !Array.isArray(v.decodes)) return null;
  return v.decodes.map(parseDecodeResult).filter((d): d is DecodeResult => d !== null);
}

export function parseRecordingDecode(v: unknown): RecordingDecode | null {
  if (!isObj(v) || str(v.id) === null) return null;
  return {
    id: v.id as string,
    status: status(v.status),
    pipeline: str(v.pipeline),
    images: num(v.images) ?? 0,
    rawDeleted: v.raw_deleted === true,
    error: str(v.error),
  };
}

/** A product file of a decode. `download` asks for it as an attachment. The token goes in the query: an <img> cannot send headers. */
export function decodeFileUrl(a: StationAddress, id: string, path: string, download = false): string {
  const q = new URLSearchParams();
  if (a.token) q.set('token', a.token);
  if (download) q.set('download', '1');
  const rel = path.split('/').map(encodeURIComponent).join('/');
  const query = q.toString();
  return `${stationHttpBase(a)}/api/decodes/${encodeURIComponent(id)}/files/${rel}${query ? `?${query}` : ''}`;
}

/** The file name part of a product path. */
export function imageLabel(path: string): string {
  return path.split('/').pop() ?? path;
}

/** Label for a pipeline id, from the station's list when it has one. */
export function pipelineLabel(id: string | null, pipelines: DecodePipeline[]): string {
  if (!id) return 'none';
  return pipelines.find((p) => p.id === id)?.label ?? id;
}

/** When a recording started, from its SatDump-style name (`YYYY-MM-DD_HH-MM-SS_...`, UTC), or null. */
export function recordingStartMs(name: string): number | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})_(\d{2})-(\d{2})-(\d{2})_/.exec(name);
  if (!m) return null;
  const [y, mo, d, h, mi, s] = m.slice(1).map(Number) as [number, number, number, number, number, number];
  const ms = Date.UTC(y, mo - 1, d, h, mi, s);
  return Number.isNaN(ms) ? null : ms;
}
