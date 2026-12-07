/**
 * Station protocol (see station/PROTOCOL.md): message types, parsing and the
 * binary spectrum and audio frames. Pure functions, no I/O.
 *
 * The wire uses snake_case; everything here is converted to camelCase at the
 * boundary. Parsers never throw: malformed input returns null (or is
 * reported as `{ type: 'unknown' }`) so a newer or broken server cannot crash
 * the app.
 */

import { parseDecodeState, parseRecordingDecode, type DecodeState, type RecordingDecode } from './decode';
import { parseRecordedPass, parseSchedule, type RecordedPass, type ScheduleState } from './schedule';

export const STATION_PROTOCOL_VERSION = 1;
export const DEFAULT_STATION_PORT = 8765;

/** WebSocket close codes the station uses. */
export const CLOSE_UNAUTHORIZED = 4401;
export const CLOSE_FORBIDDEN_ORIGIN = 4403;

export type GainMode = 'manual' | 'auto';

export type DemodMode = 'wfm' | 'nfm';

export interface StationSettings {
  centerFreqHz: number;
  sampleRateHz: number;
  gainMode: GainMode;
  gainDb: number;
  ppm: number;
  biasTee: boolean;
  fftSize: number;
  frameRateHz: number;
  averaging: number;
  /** FM listening frequency (VFO), absolute, inside the received band. */
  vfoFreqHz: number;
  demodMode: DemodMode;
  demodBandwidthHz: number;
  /** Channel level that opens the squelch, dBFS. Null: always open. */
  squelchDb: number | null;
}

export type StationSettingsPatch = Partial<StationSettings>;

export interface RecordingFormatInfo {
  id: string;
  extension: string;
  bytesPerSample: number;
  label: string;
}

export interface DemodModeInfo {
  id: DemodMode;
  label: string;
  defaultBandwidthHz: number;
  bandwidthRangeHz: [number, number];
}

export interface AudioCapabilities {
  sampleRateHz: number;
  squelchRangeDb: [number, number];
  modes: DemodModeInfo[];
}

export interface StationCapabilities {
  sampleRatesHz: number[];
  sampleRateRangesHz: [number, number][];
  freqRangeHz: [number, number];
  ppmRange: [number, number];
  fftSizes: number[];
  frameRateRangeHz: [number, number];
  averagingRange: [number, number];
  formats: RecordingFormatInfo[];
  /** Null when the station is too old to demodulate. */
  audio: AudioCapabilities | null;
}

export interface StationDevice {
  connected: boolean;
  error: string | null;
  name: string | null;
  tuner: string | null;
  gainsDb: number[];
  supportsBiasTee: boolean;
  simulated: boolean;
}

export interface RecordingStatus {
  name: string;
  format: string;
  centerFreqHz: number;
  sampleRateHz: number;
  startedAt: string;
  endedAt: string | null;
  elapsedS: number;
  bytes: number;
  samples: number;
  droppedSamples: number;
  stopReason: string | null;
  bufferedBytes: number | null;
  /** Set when the station recorded this pass on its own. */
  pass: RecordedPass | null;
}

export interface DiskStatus {
  path: string;
  freeBytes: number;
  totalBytes: number;
  minFreeBytes: number;
}

export interface StationStatus {
  time: string;
  streaming: boolean;
  samplesTotal: number;
  clients: number;
  /** IQ samples the demodulator skipped because the Pi could not keep up. Audio only. */
  audioDroppedSamples: number;
  recording: RecordingStatus | null;
  disk: DiskStatus | null;
}

/** One entry of GET /api/recordings. Fields are null when a file has no sidecar. */
export interface RecordingEntry {
  name: string;
  metaName: string | null;
  format: string | null;
  centerFreqHz: number | null;
  sampleRateHz: number | null;
  gainMode: string | null;
  gainDb: number | null;
  start: string | null;
  end: string | null;
  sampleCount: number | null;
  droppedSamples: number;
  stopReason: string | null;
  sizeBytes: number | null;
  missingData: boolean;
  active: boolean;
  retunes: number;
  /** Set for automatic pass recordings. */
  pass: RecordedPass | null;
  /** Its decode on the station, if it was queued or decoded. */
  decode: RecordingDecode | null;
}

export interface HelloMessage {
  type: 'hello';
  protocol: number;
  server: string;
  capabilities: StationCapabilities;
  settings: StationSettings;
  device: StationDevice;
  status: StationStatus | null;
  /** Null for an older station without automatic recording. */
  schedule: ScheduleState | null;
  /** Null for an older station that does not decode. */
  decode: DecodeState | null;
}

export type ServerMessage =
  | HelloMessage
  | { type: 'settings'; settings: StationSettings }
  | { type: 'device'; device: StationDevice }
  | { type: 'status'; status: StationStatus }
  | { type: 'recording_started'; recording: RecordingStatus }
  | { type: 'recording_stopped'; recording: RecordingStatus }
  | { type: 'recordings_changed' }
  | { type: 'schedule'; schedule: ScheduleState }
  | { type: 'decode'; decode: DecodeState }
  | { type: 'decodes_changed' }
  | {
      type: 'ack';
      id: number | string | null;
      settings: StationSettings | null;
      recording: RecordingStatus | null;
      schedule: ScheduleState | null;
      decode: DecodeState | null;
    }
  | { type: 'error'; id: number | string | null; code: string; message: string; field: string | null }
  | { type: 'pong'; id: number | string | null }
  | { type: 'unknown'; raw: string };

// ---------------------------------------------------------------------------
// Field readers

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);
const numList = (v: unknown): number[] => (Array.isArray(v) ? v.filter((x): x is number => num(x) !== null) : []);
const pair = (v: unknown, fallback: [number, number]): [number, number] => {
  const l = numList(v);
  return l.length === 2 ? [l[0]!, l[1]!] : fallback;
};
const msgId = (v: unknown): number | string | null => (typeof v === 'number' || typeof v === 'string' ? v : null);

const isDemodMode = (v: unknown): v is DemodMode => v === 'wfm' || v === 'nfm';

export function parseSettings(v: unknown): StationSettings | null {
  if (!isObj(v)) return null;
  const s = {
    centerFreqHz: num(v.center_freq_hz),
    sampleRateHz: num(v.sample_rate_hz),
    gainMode: v.gain_mode === 'auto' || v.gain_mode === 'manual' ? v.gain_mode : null,
    gainDb: num(v.gain_db),
    ppm: num(v.ppm),
    biasTee: typeof v.bias_tee === 'boolean' ? v.bias_tee : null,
    fftSize: num(v.fft_size),
    frameRateHz: num(v.frame_rate_hz),
    averaging: num(v.averaging),
    // Missing on a station without audio (capabilities.audio is null then).
    vfoFreqHz: num(v.vfo_freq_hz) ?? num(v.center_freq_hz),
    demodMode: isDemodMode(v.demod_mode) ? v.demod_mode : 'nfm',
    demodBandwidthHz: num(v.demod_bandwidth_hz) ?? 12_500,
  };
  return Object.values(s).some((x) => x === null) ? null : ({ ...s, squelchDb: num(v.squelch_db) } as StationSettings);
}

const WIRE_NAMES: Record<keyof StationSettings, string> = {
  centerFreqHz: 'center_freq_hz',
  sampleRateHz: 'sample_rate_hz',
  gainMode: 'gain_mode',
  gainDb: 'gain_db',
  ppm: 'ppm',
  biasTee: 'bias_tee',
  fftSize: 'fft_size',
  frameRateHz: 'frame_rate_hz',
  averaging: 'averaging',
  vfoFreqHz: 'vfo_freq_hz',
  demodMode: 'demod_mode',
  demodBandwidthHz: 'demod_bandwidth_hz',
  squelchDb: 'squelch_db',
};

/** camelCase patch to the wire's `params` object. Undefined fields are left out. */
export function settingsPatchToWire(patch: StationSettingsPatch): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(patch) as [keyof StationSettings, unknown][]) {
    if (value !== undefined && key in WIRE_NAMES) out[WIRE_NAMES[key]] = value;
  }
  return out;
}

export function parseDevice(v: unknown): StationDevice | null {
  if (!isObj(v) || typeof v.connected !== 'boolean') return null;
  return {
    connected: v.connected,
    error: str(v.error),
    name: str(v.name),
    tuner: str(v.tuner),
    gainsDb: numList(v.gains_db),
    supportsBiasTee: v.supports_bias_tee === true,
    simulated: v.simulated === true,
  };
}

export function parseRecordingStatus(v: unknown): RecordingStatus | null {
  if (!isObj(v)) return null;
  const name = str(v.name);
  const format = str(v.format);
  if (name === null || format === null) return null;
  return {
    name,
    format,
    centerFreqHz: num(v.center_freq_hz) ?? 0,
    sampleRateHz: num(v.sample_rate_hz) ?? 0,
    startedAt: str(v.started_at) ?? '',
    endedAt: str(v.ended_at),
    elapsedS: num(v.elapsed_s) ?? 0,
    bytes: num(v.bytes) ?? 0,
    samples: num(v.samples) ?? 0,
    droppedSamples: num(v.dropped_samples) ?? 0,
    stopReason: str(v.stop_reason),
    bufferedBytes: num(v.buffered_bytes),
    pass: parseRecordedPass(v.pass),
  };
}

export function parseDisk(v: unknown): DiskStatus | null {
  if (!isObj(v)) return null;
  const free = num(v.free_bytes);
  const total = num(v.total_bytes);
  if (free === null || total === null) return null;
  return { path: str(v.path) ?? '', freeBytes: free, totalBytes: total, minFreeBytes: num(v.min_free_bytes) ?? 0 };
}

export function parseStatus(v: unknown): StationStatus | null {
  if (!isObj(v)) return null;
  return {
    time: str(v.time) ?? '',
    streaming: v.streaming === true,
    samplesTotal: num(v.samples_total) ?? 0,
    clients: num(v.clients) ?? 0,
    audioDroppedSamples: isObj(v.audio) ? (num(v.audio.dropped_samples) ?? 0) : 0,
    recording: v.recording == null ? null : parseRecordingStatus(v.recording),
    disk: parseDisk(v.disk),
  };
}

function parseAudioCapabilities(v: unknown): AudioCapabilities | null {
  if (!isObj(v) || v.encoding !== 's16le' || v.channels !== 1) return null;
  const sampleRateHz = num(v.sample_rate_hz);
  const modes = Array.isArray(v.modes)
    ? v.modes.flatMap((m): DemodModeInfo[] => {
        if (!isObj(m) || !isDemodMode(m.id)) return [];
        const bandwidth = num(m.default_bandwidth_hz);
        return bandwidth === null
          ? []
          : [{ id: m.id, label: str(m.label) ?? m.id, defaultBandwidthHz: bandwidth, bandwidthRangeHz: pair(m.bandwidth_range_hz, [bandwidth, bandwidth]) }];
      })
    : [];
  if (sampleRateHz === null || sampleRateHz <= 0 || modes.length === 0) return null;
  return { sampleRateHz, squelchRangeDb: pair(v.squelch_range_db, [-120, 0]), modes };
}

export function parseCapabilities(v: unknown): StationCapabilities | null {
  if (!isObj(v)) return null;
  const formats = Array.isArray(v.formats)
    ? v.formats.flatMap((f) => {
        if (!isObj(f) || str(f.id) === null) return [];
        return [{ id: f.id as string, extension: str(f.extension) ?? '', bytesPerSample: num(f.bytes_per_sample) ?? 0, label: str(f.label) ?? (f.id as string) }];
      })
    : [];
  const ranges = Array.isArray(v.sample_rate_ranges_hz) ? v.sample_rate_ranges_hz.map((r) => pair(r, [0, 0])) : [];
  return {
    sampleRatesHz: numList(v.sample_rates_hz),
    sampleRateRangesHz: ranges,
    freqRangeHz: pair(v.freq_range_hz, [24e6, 1766e6]),
    ppmRange: pair(v.ppm_range, [-200, 200]),
    fftSizes: numList(v.fft_sizes),
    frameRateRangeHz: pair(v.frame_rate_range_hz, [1, 30]),
    averagingRange: pair(v.averaging_range, [1, 32]),
    formats,
    audio: parseAudioCapabilities(v.audio),
  };
}

export function parseRecordingEntry(v: unknown): RecordingEntry | null {
  if (!isObj(v) || str(v.name) === null) return null;
  return {
    name: v.name as string,
    metaName: str(v.meta_name),
    format: str(v.format),
    centerFreqHz: num(v.center_freq_hz),
    sampleRateHz: num(v.sample_rate_hz),
    gainMode: str(v.gain_mode),
    gainDb: num(v.gain_db),
    start: str(v.start),
    end: str(v.end),
    sampleCount: num(v.sample_count),
    droppedSamples: num(v.dropped_samples) ?? 0,
    stopReason: str(v.stop_reason),
    sizeBytes: num(v.size_bytes),
    missingData: v.missing_data === true,
    active: v.active === true,
    retunes: num(v.retunes) ?? 0,
    pass: parseRecordedPass(v.pass),
    decode: parseRecordingDecode(v.decode),
  };
}

export function parseRecordingList(v: unknown): { recordings: RecordingEntry[]; disk: DiskStatus | null } | null {
  if (!isObj(v) || !Array.isArray(v.recordings)) return null;
  return {
    recordings: v.recordings.map(parseRecordingEntry).filter((r): r is RecordingEntry => r !== null),
    disk: parseDisk(v.disk),
  };
}

/** Parse one text message from the station. Returns null for a malformed known message. */
export function parseServerMessage(text: string): ServerMessage | null {
  let m: unknown;
  try {
    m = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isObj(m) || typeof m.type !== 'string') return null;
  switch (m.type) {
    case 'hello': {
      const protocol = num(m.protocol);
      const capabilities = parseCapabilities(m.capabilities);
      const settings = parseSettings(m.settings);
      const device = parseDevice(m.device);
      if (protocol === null || !capabilities || !settings || !device) return null;
      return { type: 'hello', protocol, server: str(m.server) ?? 'station', capabilities, settings, device, status: parseStatus(m.status), schedule: parseSchedule(m.schedule), decode: parseDecodeState(m.decode) };
    }
    case 'settings': {
      const settings = parseSettings(m.settings);
      return settings && { type: 'settings', settings };
    }
    case 'device': {
      const device = parseDevice(m.device);
      return device && { type: 'device', device };
    }
    case 'status': {
      // Status fields sit at the top level of the message, next to `type`.
      const status = parseStatus(m);
      return status && { type: 'status', status };
    }
    case 'recording_started':
    case 'recording_stopped': {
      const recording = parseRecordingStatus(m.recording);
      return recording && { type: m.type, recording };
    }
    case 'schedule': {
      const schedule = parseSchedule(m.schedule);
      return schedule && { type: 'schedule', schedule };
    }
    case 'decode': {
      const decode = parseDecodeState(m.decode);
      return decode && { type: 'decode', decode };
    }
    case 'recordings_changed':
      return { type: 'recordings_changed' };
    case 'decodes_changed':
      return { type: 'decodes_changed' };
    case 'ack':
      return {
        type: 'ack',
        id: msgId(m.id),
        settings: m.settings === undefined ? null : parseSettings(m.settings),
        recording: m.recording == null ? null : parseRecordingStatus(m.recording),
        schedule: parseSchedule(m.schedule),
        decode: parseDecodeState(m.decode),
      };
    case 'error':
      return { type: 'error', id: msgId(m.id), code: str(m.code) ?? 'error', message: str(m.message) ?? 'unknown error', field: str(m.field) };
    case 'pong':
      return { type: 'pong', id: msgId(m.id) };
    default:
      return { type: 'unknown', raw: text };
  }
}

// ---------------------------------------------------------------------------
// Binary spectrum frame

export const FRAME_KIND_SPECTRUM = 1;
export const FRAME_HEADER_BYTES = 40;

export interface SpectrumFrame {
  seq: number;
  centerFreqHz: number;
  sampleRateHz: number;
  /** Unix seconds when the station computed the frame. */
  timestampS: number;
  fftSize: number;
  /** dBFS per bin, lowest frequency first. Bin i is centered at center + (i - n/2) * rate / n. */
  db: Float32Array;
}

/**
 * Decode a binary spectrum frame: a 40-byte little-endian header, then int16
 * hundredths of a dB. Returns null for anything that is not a well-formed
 * version-1 spectrum frame.
 */
export function decodeSpectrumFrame(buf: ArrayBuffer): SpectrumFrame | null {
  if (buf.byteLength < FRAME_HEADER_BYTES) return null;
  const v = new DataView(buf);
  if (v.getUint8(0) !== FRAME_KIND_SPECTRUM || v.getUint8(1) !== 1) return null;
  const headerBytes = v.getUint16(2, true);
  const count = v.getUint32(36, true);
  if (headerBytes < FRAME_HEADER_BYTES || headerBytes % 2 !== 0 || headerBytes + count * 2 > buf.byteLength || count === 0) return null;
  const db = new Float32Array(count);
  for (let i = 0; i < count; i++) db[i] = v.getInt16(headerBytes + i * 2, true) / 100;
  return {
    seq: v.getUint32(4, true),
    centerFreqHz: v.getFloat64(8, true),
    sampleRateHz: v.getFloat64(16, true),
    timestampS: v.getFloat64(24, true),
    fftSize: v.getUint32(32, true),
    db,
  };
}

// ---------------------------------------------------------------------------
// Binary audio frame

export const FRAME_KIND_AUDIO = 2;
export const AUDIO_HEADER_BYTES = 32;
const FLAG_SQUELCHED = 1;

export interface AudioFrame {
  seq: number;
  vfoFreqHz: number;
  /** Mean power in the channel filter, dBFS. */
  levelDb: number;
  sampleRateHz: number;
  /** The squelch is closed: `samples` is silence. */
  squelched: boolean;
  /** Mono, -1 to 1. */
  samples: Float32Array<ArrayBuffer>;
}

/** What a binary message holds, by its first byte. */
export function frameKind(buf: ArrayBuffer): number | null {
  return buf.byteLength > 0 ? new Uint8Array(buf, 0, 1)[0]! : null;
}

/**
 * Decode a binary audio frame: a 32-byte little-endian header, then signed
 * 16-bit mono PCM. A squelched frame has no PCM and stands for silence of the
 * same length. Returns null for anything that is not a well-formed version-1
 * audio frame.
 */
export function decodeAudioFrame(buf: ArrayBuffer): AudioFrame | null {
  if (buf.byteLength < AUDIO_HEADER_BYTES) return null;
  const v = new DataView(buf);
  if (v.getUint8(0) !== FRAME_KIND_AUDIO || v.getUint8(1) !== 1) return null;
  const headerBytes = v.getUint16(2, true);
  const sampleRateHz = v.getUint32(20, true);
  const count = v.getUint32(24, true);
  const squelched = (v.getUint8(28) & FLAG_SQUELCHED) !== 0;
  if (headerBytes < AUDIO_HEADER_BYTES || sampleRateHz === 0 || count === 0 || count > sampleRateHz * 5) return null;
  if (!squelched && headerBytes + count * 2 > buf.byteLength) return null;
  const samples = new Float32Array(count);
  if (!squelched) for (let i = 0; i < count; i++) samples[i] = v.getInt16(headerBytes + i * 2, true) / 32768;
  return { seq: v.getUint32(4, true), vfoFreqHz: v.getFloat64(8, true), levelDb: v.getFloat32(16, true), sampleRateHz, squelched, samples };
}

// ---------------------------------------------------------------------------
// Addresses

export interface StationAddress {
  host: string;
  port: number;
  token: string;
}

/**
 * Normalize what a person types as the host: drops a scheme, path and
 * trailing slash, and takes a port written as `host:port`. IPv6 literals stay
 * bracketed. Returns null for an empty or unusable host.
 */
export function normalizeHost(input: string): { host: string; port: number | null } | null {
  let s = input.trim();
  if (!s) return null;
  s = s.replace(/^[a-z][a-z0-9+.-]*:\/\//i, '');
  s = s.split(/[/?#]/)[0] ?? '';
  let port: number | null = null;
  const v6 = /^\[([0-9a-f:.]+)\](?::(\d+))?$/i.exec(s);
  if (v6) {
    if (v6[2]) port = Number(v6[2]);
    return { host: `[${v6[1]}]`, port };
  }
  if ((s.match(/:/g) ?? []).length > 1) return /^[0-9a-f:.]+$/i.test(s) ? { host: `[${s}]`, port: null } : null;
  const hp = /^([^:\s]+)(?::(\d+))?$/.exec(s);
  if (!hp) return null;
  if (hp[2]) port = Number(hp[2]);
  if (port !== null && (port < 1 || port > 65535)) return null;
  return { host: hp[1]!, port };
}

export function stationHttpBase(a: StationAddress): string {
  return `http://${a.host}:${a.port}`;
}

export function stationWsUrl(a: StationAddress, spectrum: boolean): string {
  const q = new URLSearchParams();
  if (a.token) q.set('token', a.token);
  q.set('spectrum', spectrum ? '1' : '0');
  return `ws://${a.host}:${a.port}/ws?${q}`;
}

/** Download URL. The token goes in the query because a plain link cannot send headers. */
export function recordingDownloadUrl(a: StationAddress, name: string, meta = false): string {
  const path = `/api/recordings/${encodeURIComponent(name)}${meta ? '/meta' : ''}`;
  return a.token ? `${stationHttpBase(a)}${path}?token=${encodeURIComponent(a.token)}` : `${stationHttpBase(a)}${path}`;
}
