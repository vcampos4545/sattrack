/**
 * Automatic recording schedule as mirrored from the station (see
 * station/PROTOCOL.md, "Automatic recording"): types, parsing, presets and
 * display logic. Pure functions, no I/O. Times on the wire are ISO strings;
 * here they are UTC ms.
 */
import type { ObserverLocation } from '../../types/observer';
import type { SatelliteRecord } from '../../types/satellite';

export type PassAction = 'auto' | 'skip' | 'take_over';
export type WhenRecording = 'wait' | 'take_over';
export type PassOutcome = 'scheduled' | 'recording' | 'waiting' | 'skipped';
export type RecentOutcome = 'recorded' | 'missed' | 'skipped';

/** What an automatic recording says about its pass. */
export interface RecordedPass {
  satelliteName: string;
  noradId: number;
  aosMs: number | null;
  losMs: number | null;
  maxElevationDeg: number | null;
}

/** Settings a satellite's passes are recorded with. */
export interface SatelliteSettings {
  name: string;
  enabled: boolean;
  /** Higher wins when passes overlap. */
  priority: number;
  centerFreqHz: number;
  sampleRateHz: number;
  format: string;
  gainMode: 'manual' | 'auto';
  gainDb: number;
  biasTee: boolean;
  /** Passes that peak lower are not recorded. */
  minElevationDeg: number;
  /** SatDump pipeline its passes are decoded with on the station; null: not decoded. */
  decodePipeline: string | null;
}

export interface ScheduledSatellite extends SatelliteSettings {
  noradId: number;
  /** Null until the station has tried to download elements. */
  elements: { epochMs: number | null; fetchedAtMs: number | null; error: string | null } | null;
}

export interface ScheduledPass {
  noradId: number;
  name: string;
  /** The wire's AOS string: identifies the pass in `schedule_pass`. */
  aos: string;
  aosMs: number;
  losMs: number;
  /** Recording times: AOS and LOS plus the margins. */
  startMs: number;
  stopMs: number;
  maxElevationDeg: number;
  outcome: PassOutcome;
  reason: string | null;
  action: PassAction;
}

export interface RecentPass {
  noradId: number;
  name: string;
  aosMs: number;
  losMs: number;
  maxElevationDeg: number | null;
  outcome: RecentOutcome;
  reason: string | null;
  recordings: string[];
}

export interface ScheduleLocation {
  latitudeDeg: number;
  longitudeDeg: number;
  altitudeM: number;
  label: string;
}

export interface ScheduleState {
  enabled: boolean;
  observer: ScheduleLocation | null;
  leadS: number;
  trailS: number;
  whenRecording: WhenRecording;
  /** Decode each recorded pass on the station (satellites with a pipeline). */
  decodeAfterPass: boolean;
  /** Delete the raw IQ file after a successful decode. */
  deleteRawAfterDecode: boolean;
  satellites: ScheduledSatellite[];
  passes: ScheduledPass[];
  recent: RecentPass[];
}

export type SchedulePatch = Partial<
  Pick<ScheduleState, 'enabled' | 'observer' | 'leadS' | 'trailS' | 'whenRecording' | 'decodeAfterPass' | 'deleteRawAfterDecode'>
>;

// ---------------------------------------------------------------------------
// Parsing

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);
const time = (v: unknown): number | null => {
  const ms = typeof v === 'string' ? Date.parse(v) : Number.NaN;
  return Number.isNaN(ms) ? null : ms;
};
const oneOf = <T extends string>(v: unknown, options: readonly T[], fallback: T): T => (options.includes(v as T) ? (v as T) : fallback);
const list = <T>(v: unknown, parse: (item: unknown) => T | null): T[] =>
  Array.isArray(v) ? v.map(parse).filter((x): x is T => x !== null) : [];

export function parseRecordedPass(v: unknown): RecordedPass | null {
  if (!isObj(v)) return null;
  const noradId = num(v.norad_id);
  if (noradId === null) return null;
  return {
    satelliteName: str(v.satellite_name) ?? `NORAD ${noradId}`,
    noradId,
    aosMs: time(v.aos),
    losMs: time(v.los),
    maxElevationDeg: num(v.max_elevation_deg),
  };
}

function parseSatellite(v: unknown): ScheduledSatellite | null {
  if (!isObj(v)) return null;
  const noradId = num(v.norad_id);
  const centerFreqHz = num(v.center_freq_hz);
  const sampleRateHz = num(v.sample_rate_hz);
  if (noradId === null || centerFreqHz === null || sampleRateHz === null) return null;
  return {
    noradId,
    name: str(v.name) ?? `NORAD ${noradId}`,
    enabled: v.enabled === true,
    priority: num(v.priority) ?? 50,
    centerFreqHz,
    sampleRateHz,
    format: str(v.format) ?? 'cu8',
    gainMode: v.gain_mode === 'auto' ? 'auto' : 'manual',
    gainDb: num(v.gain_db) ?? 0,
    biasTee: v.bias_tee === true,
    minElevationDeg: num(v.min_elevation_deg) ?? 0,
    decodePipeline: str(v.decode_pipeline),
    elements: isObj(v.elements)
      ? { epochMs: time(v.elements.epoch), fetchedAtMs: time(v.elements.fetched_at), error: str(v.elements.error) }
      : null,
  };
}

function parsePass(v: unknown): ScheduledPass | null {
  if (!isObj(v)) return null;
  const noradId = num(v.norad_id);
  const aosMs = time(v.aos);
  const losMs = time(v.los);
  if (noradId === null || aosMs === null || losMs === null) return null;
  return {
    noradId,
    name: str(v.name) ?? `NORAD ${noradId}`,
    aos: v.aos as string,
    aosMs,
    losMs,
    startMs: time(v.start) ?? aosMs,
    stopMs: time(v.stop) ?? losMs,
    maxElevationDeg: num(v.max_elevation_deg) ?? 0,
    outcome: oneOf(v.outcome, ['scheduled', 'recording', 'waiting', 'skipped'], 'skipped'),
    reason: str(v.reason),
    action: oneOf(v.action, ['auto', 'skip', 'take_over'], 'auto'),
  };
}

function parseRecent(v: unknown): RecentPass | null {
  if (!isObj(v)) return null;
  const noradId = num(v.norad_id);
  const aosMs = time(v.aos);
  const losMs = time(v.los);
  if (noradId === null || aosMs === null || losMs === null) return null;
  return {
    noradId,
    name: str(v.name) ?? `NORAD ${noradId}`,
    aosMs,
    losMs,
    maxElevationDeg: num(v.max_elevation_deg),
    outcome: oneOf(v.outcome, ['recorded', 'missed', 'skipped'], 'missed'),
    reason: str(v.reason),
    recordings: list(v.recordings, str),
  };
}

function parseLocation(v: unknown): ScheduleLocation | null {
  if (!isObj(v)) return null;
  const latitudeDeg = num(v.latitude_deg);
  const longitudeDeg = num(v.longitude_deg);
  if (latitudeDeg === null || longitudeDeg === null) return null;
  return { latitudeDeg, longitudeDeg, altitudeM: num(v.altitude_m) ?? 0, label: str(v.label) ?? '' };
}

/** Null when absent: the station is older and has no schedule. */
export function parseSchedule(v: unknown): ScheduleState | null {
  if (!isObj(v) || typeof v.enabled !== 'boolean') return null;
  return {
    enabled: v.enabled,
    observer: parseLocation(v.observer),
    leadS: num(v.lead_s) ?? 0,
    trailS: num(v.trail_s) ?? 0,
    whenRecording: oneOf(v.when_recording, ['wait', 'take_over'], 'wait'),
    // Absent on a station that does not decode.
    decodeAfterPass: v.decode_after_pass === true,
    deleteRawAfterDecode: v.delete_raw_after_decode === true,
    satellites: list(v.satellites, parseSatellite),
    passes: list(v.passes, parsePass),
    recent: list(v.recent, parseRecent),
  };
}

// ---------------------------------------------------------------------------
// Commands

const SATELLITE_WIRE: Record<keyof SatelliteSettings, string> = {
  name: 'name',
  enabled: 'enabled',
  priority: 'priority',
  centerFreqHz: 'center_freq_hz',
  sampleRateHz: 'sample_rate_hz',
  format: 'format',
  gainMode: 'gain_mode',
  gainDb: 'gain_db',
  biasTee: 'bias_tee',
  minElevationDeg: 'min_elevation_deg',
  decodePipeline: 'decode_pipeline',
};

export function satelliteToWire(noradId: number, patch: Partial<SatelliteSettings>): Record<string, unknown> {
  const out: Record<string, unknown> = { norad_id: noradId };
  for (const [key, value] of Object.entries(patch) as [keyof SatelliteSettings, unknown][]) {
    if (value !== undefined && key in SATELLITE_WIRE) out[SATELLITE_WIRE[key]] = value;
  }
  return out;
}

export function schedulePatchToWire(patch: SchedulePatch): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (patch.enabled !== undefined) out.enabled = patch.enabled;
  if (patch.leadS !== undefined) out.lead_s = patch.leadS;
  if (patch.trailS !== undefined) out.trail_s = patch.trailS;
  if (patch.whenRecording !== undefined) out.when_recording = patch.whenRecording;
  if (patch.decodeAfterPass !== undefined) out.decode_after_pass = patch.decodeAfterPass;
  if (patch.deleteRawAfterDecode !== undefined) out.delete_raw_after_decode = patch.deleteRawAfterDecode;
  if (patch.observer !== undefined) {
    const o = patch.observer;
    out.observer = o && { latitude_deg: o.latitudeDeg, longitude_deg: o.longitudeDeg, altitude_m: o.altitudeM, label: o.label };
  }
  return out;
}

export function locationFromObserver(o: ObserverLocation): ScheduleLocation {
  return { latitudeDeg: o.latitudeDeg, longitudeDeg: o.longitudeDeg, altitudeM: o.altitudeM, label: (o.label ?? '').slice(0, 100) };
}

/** Whether the station's location is (to about a meter) the app's observer. */
export function sameLocation(a: ScheduleLocation | null, o: ObserverLocation): boolean {
  return (
    a !== null &&
    Math.abs(a.latitudeDeg - o.latitudeDeg) < 1e-5 &&
    Math.abs(a.longitudeDeg - o.longitudeDeg) < 1e-5 &&
    Math.abs(a.altitudeM - o.altitudeM) < 1
  );
}

// ---------------------------------------------------------------------------
// Presets

export type RadioSettings = Pick<
  SatelliteSettings,
  'centerFreqHz' | 'sampleRateHz' | 'format' | 'gainMode' | 'gainDb' | 'biasTee' | 'minElevationDeg' | 'decodePipeline'
>;

export interface SchedulePreset {
  id: string;
  label: string;
  settings: RadioSettings;
}

const LRPT: RadioSettings = {
  centerFreqHz: 137_900_000,
  sampleRateHz: 1_024_000,
  format: 'cu8',
  gainMode: 'manual',
  gainDb: 33.8,
  biasTee: false,
  minElevationDeg: 15,
  decodePipeline: 'meteor_m2-x_lrpt',
};

export const SCHEDULE_PRESETS: SchedulePreset[] = [
  { id: 'meteor-137.9', label: 'Meteor-M LRPT 137.9', settings: LRPT },
  { id: 'meteor-137.1', label: 'Meteor-M LRPT 137.1', settings: { ...LRPT, centerFreqHz: 137_100_000 } },
];

/** The LRPT preset for Meteor-M2-x (CelesTrak calls them "METEOR-M2 3"), else null. */
export function presetFor(name: string): SchedulePreset | null {
  return /^METEOR[-\s]?M\s?2[-\s]\d/i.test(name.trim()) ? SCHEDULE_PRESETS[0]! : null;
}

/** Settings a newly added satellite starts with: its preset, else how the receiver is tuned now. */
export function settingsForNew(
  sat: Pick<SatelliteRecord, 'name'>,
  receiver: { centerFreqHz: number; sampleRateHz: number; gainMode: 'manual' | 'auto'; gainDb: number; biasTee: boolean } | null,
  format: string,
): Partial<SatelliteSettings> {
  const preset = presetFor(sat.name);
  if (preset) return { name: sat.name, ...preset.settings };
  if (!receiver) return { name: sat.name, format };
  const { centerFreqHz, sampleRateHz, gainMode, gainDb, biasTee } = receiver;
  return { name: sat.name, centerFreqHz, sampleRateHz, gainMode, gainDb, biasTee, format };
}

// ---------------------------------------------------------------------------
// Display

/** Above this the Pi's clock is wrong enough to miss the start of a pass, ms. */
export const CLOCK_WARN_MS = 10_000;

/** The pass being recorded or waited for now, else null. */
export function activePass(s: ScheduleState): ScheduledPass | null {
  return s.passes.find((p) => p.outcome === 'recording' || p.outcome === 'waiting') ?? null;
}

export function nextPass(s: ScheduleState, nowMs: number): ScheduledPass | null {
  return s.passes.find((p) => p.outcome === 'scheduled' && p.startMs > nowMs) ?? null;
}

/** `4:05`, or `2:04:05` from an hour up. Never negative. */
export function formatCountdown(ms: number): string {
  const s = Math.max(0, Math.ceil(ms / 1000));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const ss = String(s % 60).padStart(2, '0');
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`;
}

/** Why nothing will be recorded although the switch is on, or null. */
export function scheduleProblem(s: ScheduleState): string | null {
  if (!s.observer) return 'Set the station location so passes can be predicted.';
  if (s.satellites.length === 0) return 'Add a satellite to record.';
  const enabled = s.satellites.filter((x) => x.enabled);
  if (enabled.length === 0) return 'Every satellite is turned off.';
  const missing = enabled.filter((x) => !x.elements?.epochMs);
  if (missing.length === enabled.length) return missing[0]!.elements?.error ?? 'Waiting for orbital elements from CelesTrak.';
  return null;
}
