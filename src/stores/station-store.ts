/**
 * Pi station state: connection settings and display preferences (persisted),
 * plus the live state mirrored from the station (settings, device, status,
 * recordings). Owns the one `StationClient`.
 *
 * Spectrum frames do not go through this store (they arrive up to 30 times a
 * second): canvases subscribe with `subscribeSpectrum`, which also tells the
 * station whether this browser wants frames at all. Audio frames work the same
 * way through `subscribeAudio` (used by `stores/station-audio-store.ts`).
 */
import { create } from 'zustand';
import { createJSONStorage, persist } from 'zustand/middleware';
import {
  DEFAULT_STATION_PORT,
  normalizeHost,
  parseRecordingList,
  stationHttpBase,
  type AudioFrame,
  type RecordingEntry,
  type RecordingStatus,
  type ServerMessage,
  type SpectrumFrame,
  type StationAddress,
  type StationCapabilities,
  type StationDevice,
  type StationSettings,
  type StationSettingsPatch,
  type StationStatus,
} from '../services/station/protocol';
import { parseDecodeList, type DecodeResult, type DecodeState } from '../services/station/decode';
import { StationClient, type Ack, type PhaseInfo, type StationPhase } from '../services/station/station-client';
import type { PassAction, SatelliteSettings, SchedulePatch, ScheduleState } from '../services/station/schedule';
import { PERSIST_KEYS, safeLocalStorage } from '../services/storage';

export interface StationConnectionSettings {
  /** Host name or IP of the Pi, e.g. `raspberrypi.local` or `192.168.1.40`. */
  host: string;
  port: number;
  /** Shared token, empty when the station runs without one. */
  token: string;
  /** Reconnect on page load. Set by Connect, cleared by Disconnect. */
  autoConnect: boolean;
}

export interface StationDisplaySettings {
  /** Follow the noise floor and peaks instead of the fixed range below. */
  autoRange: boolean;
  dbMin: number;
  dbMax: number;
  /** Step for the frequency buttons, arrow keys and mouse wheel, Hz. */
  tuneStepHz: number;
  /** Recording format id for the next recording. */
  recordFormat: string;
  /** What a plain click on the spectrum sets; Shift+click does the other. */
  clickSets: ClickTarget;
  /** 0 to 1. */
  audioVolume: number;
  audioMuted: boolean;
}

export type ClickTarget = 'listen' | 'center';

export const DEFAULT_CONNECTION: StationConnectionSettings = { host: '', port: DEFAULT_STATION_PORT, token: '', autoConnect: false };
export const DEFAULT_DISPLAY: StationDisplaySettings = { autoRange: true, dbMin: -90, dbMax: -20, tuneStepHz: 10_000, recordFormat: 'cu8', clickSets: 'listen', audioVolume: 0.5, audioMuted: false };
export const TUNE_STEPS_HZ = [1_000, 5_000, 10_000, 25_000, 100_000, 1_000_000];

export type RecordingsState = 'idle' | 'loading' | 'ready' | 'error';

export interface StationState {
  connection: StationConnectionSettings;
  display: StationDisplaySettings;

  phase: StationPhase;
  phaseInfo: PhaseInfo;
  server: string | null;
  capabilities: StationCapabilities | null;
  settings: StationSettings | null;
  device: StationDevice | null;
  status: StationStatus | null;
  /** Automatic recording schedule, null when the station has none (older version). */
  schedule: ScheduleState | null;
  /** Station clock minus this computer's clock, ms. */
  clockOffsetMs: number;
  /** The most recent recording that stopped this session, with its stop reason. */
  lastStopped: RecordingStatus | null;
  recordings: RecordingEntry[];
  recordingsState: RecordingsState;
  recordingsError: string | null;
  /** The station's decoder (SatDump on the Pi), null when the station does not decode. */
  decode: DecodeState | null;
  /** Decoded passes on the station, newest first. */
  decodes: DecodeResult[];
  decodesState: RecordingsState;
  decodesError: string | null;
  /** Last failed command (a rejected setting, a recording that could not start). */
  commandError: string | null;

  setConnection(patch: Partial<StationConnectionSettings>): void;
  /** Validates the address and connects. Returns an error message for a bad host or port. */
  connect(patch?: Partial<StationConnectionSettings>): string | null;
  disconnect(): void;
  retryNow(): void;
  updateSettings(patch: StationSettingsPatch): Promise<boolean>;
  startRecording(): Promise<boolean>;
  stopRecording(): Promise<boolean>;
  refreshRecordings(): Promise<void>;
  deleteRecording(name: string): Promise<boolean>;
  refreshDecodes(): Promise<void>;
  /** Queue a recording for decoding on the station. */
  decodeRecording(name: string, pipeline?: string): Promise<boolean>;
  cancelDecode(name: string): Promise<boolean>;
  deleteDecode(id: string): Promise<boolean>;
  setSchedule(patch: SchedulePatch): Promise<boolean>;
  putScheduledSatellite(noradId: number, patch: Partial<SatelliteSettings>): Promise<boolean>;
  removeScheduledSatellite(noradId: number): Promise<boolean>;
  setPassAction(noradId: number, aos: string, action: PassAction): Promise<boolean>;
  setDisplay(patch: Partial<StationDisplaySettings>): void;
  dismissError(): void;
}

const LIVE_RESET = {
  server: null,
  capabilities: null,
  settings: null,
  device: null,
  status: null,
  schedule: null,
  decode: null,
} satisfies Partial<StationState>;

/**
 * State changes for one message from the station. Pure, so the store's
 * reaction to the protocol is testable without a socket.
 */
export function applyServerMessage(state: Pick<StationState, 'status'>, msg: ServerMessage): Partial<StationState> {
  switch (msg.type) {
    case 'hello':
      return {
        server: msg.server,
        capabilities: msg.capabilities,
        settings: msg.settings,
        device: msg.device,
        status: msg.status,
        schedule: msg.schedule,
        decode: msg.decode,
      };
    case 'settings':
      return { settings: msg.settings };
    case 'device':
      return { device: msg.device };
    case 'status':
      return { status: msg.status };
    case 'schedule':
      return { schedule: msg.schedule };
    case 'decode':
      return { decode: msg.decode };
    case 'recording_started':
      return { status: state.status ? { ...state.status, recording: msg.recording } : state.status, lastStopped: null };
    case 'recording_stopped':
      return { status: state.status ? { ...state.status, recording: null } : state.status, lastStopped: msg.recording };
    case 'error':
      // Errors with an id belong to a request and are reported by it.
      return msg.id === null ? { commandError: msg.message } : {};
    default:
      return {};
  }
}

/** Validated address from connection settings, or an error message. */
export function addressFrom(c: StationConnectionSettings): StationAddress | string {
  const parsed = normalizeHost(c.host);
  if (!parsed) return 'Enter the Pi host name or IP address';
  const port = parsed.port ?? c.port;
  if (!Number.isInteger(port) || port < 1 || port > 65535) return 'Port must be 1 to 65535';
  return { host: parsed.host, port, token: c.token.trim() };
}

const spectrumListeners = new Set<(frame: SpectrumFrame) => void>();
const audioListeners = new Set<(frame: AudioFrame) => void>();

let client: StationClient | null = null;
let refreshTimer: ReturnType<typeof setTimeout> | null = null;

function getClient(): StationClient {
  client ??= new StationClient({
    onPhase: (phase, info) => {
      const patch: Partial<StationState> = { phase, phaseInfo: info };
      if (phase !== 'connected') Object.assign(patch, { status: null });
      if (phase === 'idle') Object.assign(patch, LIVE_RESET);
      useStationStore.setState(patch);
      if (phase === 'connected') void useStationStore.getState().refreshRecordings();
    },
    onMessage: (msg) => {
      useStationStore.setState((s) => applyServerMessage(s, msg));
      if (msg.type === 'status' || msg.type === 'hello') {
        const offset = clockOffset(msg.type === 'hello' ? msg.status?.time : msg.status.time, Date.now());
        if (offset !== null) useStationStore.setState({ clockOffsetMs: offset });
      }
      if (msg.type === 'recordings_changed') scheduleRefresh();
      // After hello: the store knows by then whether the station decodes.
      if (msg.type === 'decodes_changed' || msg.type === 'hello') scheduleDecodesRefresh();
    },
    onFrame: (frame) => spectrumListeners.forEach((l) => l(frame)),
    onAudio: (frame) => audioListeners.forEach((l) => l(frame)),
  });
  return client;
}

/** Coalesce bursts of `recordings_changed` (start + stop + delete) into one fetch. */
function scheduleRefresh(): void {
  if (refreshTimer) clearTimeout(refreshTimer);
  refreshTimer = setTimeout(() => {
    refreshTimer = null;
    void useStationStore.getState().refreshRecordings();
  }, 150);
}

let decodesTimer: ReturnType<typeof setTimeout> | null = null;

function scheduleDecodesRefresh(): void {
  if (decodesTimer) clearTimeout(decodesTimer);
  decodesTimer = setTimeout(() => {
    decodesTimer = null;
    void useStationStore.getState().refreshDecodes();
  }, 150);
}

/** Receive spectrum frames. While at least one listener exists the station streams them. */
export function subscribeSpectrum(listener: (frame: SpectrumFrame) => void): () => void {
  spectrumListeners.add(listener);
  getClient().setSpectrumWanted(true);
  return () => {
    spectrumListeners.delete(listener);
    if (spectrumListeners.size === 0) getClient().setSpectrumWanted(false);
  };
}

/** Receive demodulated audio. While at least one listener exists the station streams it. */
export function subscribeAudio(listener: (frame: AudioFrame) => void): () => void {
  audioListeners.add(listener);
  getClient().setAudioWanted(true);
  return () => {
    audioListeners.delete(listener);
    if (audioListeners.size === 0) getClient().setAudioWanted(false);
  };
}

/** Station clock minus ours. Under 2 s is network delay, not a clock difference. */
export function clockOffset(stationTime: string | undefined, nowMs: number): number | null {
  const t = Date.parse(stationTime ?? '');
  if (Number.isNaN(t)) return null;
  return Math.abs(t - nowMs) < 2000 ? 0 : t - nowMs;
}

/** Run a schedule command: takes the new state from its ack, reports a failure as `commandError`. */
async function scheduleCommand(send: (c: StationClient) => Promise<Ack>): Promise<boolean> {
  try {
    const ack = await send(getClient());
    useStationStore.setState({ commandError: null, ...(ack.schedule ? { schedule: ack.schedule } : {}) });
    return true;
  } catch (err) {
    useStationStore.setState({ commandError: `Schedule not changed: ${errorText(err)}` });
    return false;
  }
}

const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));

async function stationFetch(path: string, init: RequestInit = {}): Promise<Response> {
  const address = addressFrom(useStationStore.getState().connection);
  if (typeof address === 'string') throw new Error(address);
  const headers = new Headers(init.headers);
  if (address.token) headers.set('Authorization', `Bearer ${address.token}`);
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 10_000);
  try {
    const res = await fetch(`${stationHttpBase(address)}${path}`, { ...init, headers, signal: ctrl.signal });
    if (!res.ok) {
      let detail = res.statusText;
      try {
        detail = ((await res.json()) as { detail?: string }).detail ?? detail;
      } catch {
        // not JSON
      }
      throw new Error(res.status === 401 ? 'The station refused the token' : `${res.status} ${detail}`);
    }
    return res;
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') throw new Error('The station did not answer in time');
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

const clampNum = (v: unknown, lo: number, hi: number, fallback: number) =>
  typeof v === 'number' && Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : fallback;

/** Validate a stored copy: wrong types fall back to defaults, numbers are clamped. */
export function sanitizeStored(stored: unknown): { connection: StationConnectionSettings; display: StationDisplaySettings } {
  const s = (typeof stored === 'object' && stored !== null ? stored : {}) as {
    connection?: Partial<StationConnectionSettings>;
    display?: Partial<StationDisplaySettings>;
  };
  const c = s.connection ?? {};
  const d = s.display ?? {};
  const dbMin = clampNum(d.dbMin, -200, 50, DEFAULT_DISPLAY.dbMin);
  const dbMax = clampNum(d.dbMax, -200, 50, DEFAULT_DISPLAY.dbMax);
  return {
    connection: {
      host: typeof c.host === 'string' ? c.host : DEFAULT_CONNECTION.host,
      port: Math.round(clampNum(c.port, 1, 65535, DEFAULT_CONNECTION.port)),
      token: typeof c.token === 'string' ? c.token : DEFAULT_CONNECTION.token,
      autoConnect: typeof c.autoConnect === 'boolean' ? c.autoConnect : DEFAULT_CONNECTION.autoConnect,
    },
    display: {
      autoRange: typeof d.autoRange === 'boolean' ? d.autoRange : DEFAULT_DISPLAY.autoRange,
      dbMin: Math.min(dbMin, dbMax - 1),
      dbMax: Math.max(dbMax, dbMin + 1),
      tuneStepHz: TUNE_STEPS_HZ.includes(d.tuneStepHz as number) ? (d.tuneStepHz as number) : DEFAULT_DISPLAY.tuneStepHz,
      recordFormat: typeof d.recordFormat === 'string' && d.recordFormat ? d.recordFormat : DEFAULT_DISPLAY.recordFormat,
      clickSets: d.clickSets === 'center' || d.clickSets === 'listen' ? d.clickSets : DEFAULT_DISPLAY.clickSets,
      audioVolume: clampNum(d.audioVolume, 0, 1, DEFAULT_DISPLAY.audioVolume),
      audioMuted: typeof d.audioMuted === 'boolean' ? d.audioMuted : DEFAULT_DISPLAY.audioMuted,
    },
  };
}

export const useStationStore = create<StationState>()(
  persist(
    (set, get) => ({
      connection: DEFAULT_CONNECTION,
      display: DEFAULT_DISPLAY,
      phase: 'idle',
      phaseInfo: { attempt: 0, retryAtMs: null, detail: null },
      ...LIVE_RESET,
      clockOffsetMs: 0,
      lastStopped: null,
      recordings: [],
      recordingsState: 'idle',
      recordingsError: null,
      decodes: [],
      decodesState: 'idle',
      decodesError: null,
      commandError: null,

      setConnection: (patch) => set((s) => ({ connection: { ...s.connection, ...patch } })),

      connect: (patch) => {
        const connection = { ...get().connection, ...patch };
        const address = addressFrom(connection);
        if (typeof address === 'string') return address;
        // Store the normalized form so "http://pi.local:8765/" round-trips cleanly.
        set({
          connection: { ...connection, host: address.host, port: address.port, autoConnect: true },
          ...LIVE_RESET,
          recordings: [],
          recordingsState: 'idle',
          recordingsError: null,
          decodes: [],
          decodesState: 'idle',
          decodesError: null,
          commandError: null,
          lastStopped: null,
        });
        getClient().connect(address);
        return null;
      },

      disconnect: () => {
        set((s) => ({ connection: { ...s.connection, autoConnect: false }, recordings: [], recordingsState: 'idle', decodes: [], decodesState: 'idle' }));
        getClient().disconnect();
      },

      retryNow: () => getClient().retryNow(),

      updateSettings: async (patch) => {
        try {
          const ack = await getClient().setSettings(patch);
          set({ commandError: null, ...(ack.settings ? { settings: ack.settings } : {}) });
          return true;
        } catch (err) {
          set({ commandError: errorText(err) });
          return false;
        }
      },

      startRecording: async () => {
        try {
          await getClient().startRecording(get().display.recordFormat);
          set({ commandError: null });
          return true;
        } catch (err) {
          set({ commandError: `Could not start recording: ${errorText(err)}` });
          return false;
        }
      },

      stopRecording: async () => {
        try {
          await getClient().stopRecording();
          set({ commandError: null });
          return true;
        } catch (err) {
          set({ commandError: `Could not stop recording: ${errorText(err)}` });
          return false;
        }
      },

      refreshRecordings: async () => {
        if (get().phase !== 'connected') return;
        set({ recordingsState: get().recordings.length ? 'ready' : 'loading' });
        try {
          const res = await stationFetch('/api/recordings');
          const parsed = parseRecordingList(await res.json());
          if (!parsed) throw new Error('Unexpected answer from the station');
          set({ recordings: parsed.recordings, recordingsState: 'ready', recordingsError: null });
        } catch (err) {
          set({ recordingsState: 'error', recordingsError: errorText(err) });
        }
      },

      deleteRecording: async (name) => {
        try {
          await stationFetch(`/api/recordings/${encodeURIComponent(name)}`, { method: 'DELETE' });
          set((s) => ({ recordings: s.recordings.filter((r) => r.name !== name), commandError: null }));
          return true;
        } catch (err) {
          set({ commandError: `Could not delete ${name}: ${errorText(err)}` });
          return false;
        }
      },

      refreshDecodes: async () => {
        // An older station has no decoder (hello without `decode`) and answers 404.
        if (get().phase !== 'connected' || !get().decode) return;
        set({ decodesState: get().decodes.length ? 'ready' : 'loading' });
        try {
          const res = await stationFetch('/api/decodes');
          const parsed = parseDecodeList(await res.json());
          if (!parsed) throw new Error('Unexpected answer from the station');
          set({ decodes: parsed, decodesState: 'ready', decodesError: null });
        } catch (err) {
          set({ decodesState: 'error', decodesError: errorText(err) });
        }
      },

      decodeRecording: async (name, pipeline) => {
        try {
          const ack = await getClient().decodeRecording(name, pipeline);
          set({ commandError: null, ...(ack.decode ? { decode: ack.decode } : {}) });
          return true;
        } catch (err) {
          set({ commandError: `Could not decode ${name}: ${errorText(err)}` });
          return false;
        }
      },

      cancelDecode: async (name) => {
        try {
          const ack = await getClient().cancelDecode(name);
          set({ commandError: null, ...(ack.decode ? { decode: ack.decode } : {}) });
          return true;
        } catch (err) {
          set({ commandError: `Could not cancel the decode of ${name}: ${errorText(err)}` });
          return false;
        }
      },

      deleteDecode: async (id) => {
        try {
          await stationFetch(`/api/decodes/${encodeURIComponent(id)}`, { method: 'DELETE' });
          set((s) => ({ decodes: s.decodes.filter((d) => d.id !== id), commandError: null }));
          return true;
        } catch (err) {
          set({ commandError: `Could not delete the images of ${id}: ${errorText(err)}` });
          return false;
        }
      },

      setSchedule: (patch) => scheduleCommand((c) => c.setSchedule(patch)),
      putScheduledSatellite: (noradId, patch) => scheduleCommand((c) => c.putScheduledSatellite(noradId, patch)),
      removeScheduledSatellite: (noradId) => scheduleCommand((c) => c.removeScheduledSatellite(noradId)),
      setPassAction: (noradId, aos, action) => scheduleCommand((c) => c.setPassAction(noradId, aos, action)),

      setDisplay: (patch) => set((s) => ({ display: sanitizeStored({ display: { ...s.display, ...patch } }).display })),

      dismissError: () => set({ commandError: null }),
    }),
    {
      name: PERSIST_KEYS.station,
      version: 1,
      storage: createJSONStorage(safeLocalStorage),
      partialize: (s) => ({ connection: s.connection, display: s.display }),
      merge: (persisted, current) => ({ ...current, ...sanitizeStored(persisted) }),
    },
  ),
);

/** Current address (for download links), or null when the settings are incomplete. */
export function currentStationAddress(): StationAddress | null {
  const a = addressFrom(useStationStore.getState().connection);
  return typeof a === 'string' ? null : a;
}
