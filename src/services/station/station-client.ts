/**
 * WebSocket client for the Pi station. Owns the connection lifecycle:
 * connect, hello check, reconnect with backoff, liveness watchdog, request /
 * ack matching, and spectrum and audio subscription. No React and no store: it reports
 * through the callbacks it is given (see `stores/station-store.ts`).
 *
 * Phases:
 * - `idle`: not connected and not trying (never connected, or disconnected).
 * - `connecting`: first attempt after `connect()`.
 * - `connected`: hello received and protocol version matches.
 * - `reconnecting`: the link dropped or an attempt failed; retrying with
 *   backoff (1 s doubling to 15 s). `retryAtMs` says when the next try is.
 * - `unauthorized`, `forbidden-origin`, `incompatible`: the station refused
 *   us for a reason retrying cannot fix. Stays there until `connect()` again.
 */
import {
  CLOSE_FORBIDDEN_ORIGIN,
  CLOSE_UNAUTHORIZED,
  STATION_PROTOCOL_VERSION,
  FRAME_KIND_AUDIO,
  decodeAudioFrame,
  decodeSpectrumFrame,
  frameKind,
  parseServerMessage,
  stationWsUrl,
  type AudioFrame,
  type RecordingStatus,
  type ServerMessage,
  type SpectrumFrame,
  type StationAddress,
  type StationSettings,
  type StationSettingsPatch,
  settingsPatchToWire,
} from './protocol';
import type { DecodeState } from './decode';
import { satelliteToWire, schedulePatchToWire, type PassAction, type SatelliteSettings, type SchedulePatch, type ScheduleState } from './schedule';

export type StationPhase = 'idle' | 'connecting' | 'connected' | 'reconnecting' | 'unauthorized' | 'forbidden-origin' | 'incompatible';

export interface PhaseInfo {
  /** Failed attempts since the last successful connection. */
  attempt: number;
  /** When the next reconnect attempt starts (ms since epoch), or null while trying / not retrying. */
  retryAtMs: number | null;
  /** Human-readable reason for the current phase, when there is one. */
  detail: string | null;
}

/** The subset of the browser WebSocket the client uses (lets tests inject a fake). */
export interface WebSocketLike {
  binaryType: string;
  onopen: ((ev: unknown) => void) | null;
  onclose: ((ev: { code: number; reason: string }) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onerror: ((ev: unknown) => void) | null;
  send(data: string): void;
  close(code?: number, reason?: string): void;
}

export interface StationClientEvents {
  onPhase(phase: StationPhase, info: PhaseInfo): void;
  onMessage(msg: ServerMessage): void;
  onFrame(frame: SpectrumFrame): void;
  onAudio(frame: AudioFrame): void;
}

export interface StationClientDeps {
  createSocket(url: string): WebSocketLike;
  setTimer(fn: () => void, ms: number): unknown;
  clearTimer(handle: unknown): void;
  now(): number;
}

export interface Ack {
  settings: StationSettings | null;
  recording: RecordingStatus | null;
  schedule: ScheduleState | null;
  decode: DecodeState | null;
}

/** A request the station answered with an error message. */
export class StationRequestError extends Error {
  constructor(
    message: string,
    readonly code: string,
    readonly field: string | null = null,
  ) {
    super(message);
    this.name = 'StationRequestError';
  }
}

export const RECONNECT_BASE_MS = 1000;
export const RECONNECT_MAX_MS = 15000;
/** The station sends status every second; this much silence means the link is dead. */
export const WATCHDOG_MS = 10000;
export const REQUEST_TIMEOUT_MS = 10000;

export function reconnectDelayMs(attempt: number): number {
  return Math.min(RECONNECT_MAX_MS, RECONNECT_BASE_MS * 2 ** Math.max(0, attempt - 1));
}

const browserDeps = (): StationClientDeps => ({
  createSocket: (url) => new WebSocket(url) as unknown as WebSocketLike,
  setTimer: (fn, ms) => setTimeout(fn, ms),
  clearTimer: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
  now: () => Date.now(),
});

interface Pending {
  resolve(ack: Ack): void;
  reject(err: Error): void;
  timer: unknown;
}

export class StationClient {
  private readonly deps: StationClientDeps;
  private address: StationAddress | null = null;
  private socket: WebSocketLike | null = null;
  private socketSpectrum = false;
  private spectrumWanted = false;
  private audioWanted = false;
  private phase: StationPhase = 'idle';
  private attempt = 0;
  private retryTimer: unknown = null;
  private watchdogTimer: unknown = null;
  private refusal: { phase: StationPhase; detail: string } | null = null;
  private nextId = 1;
  private readonly pending = new Map<number, Pending>();

  constructor(
    private readonly events: StationClientEvents,
    deps: Partial<StationClientDeps> = {},
  ) {
    this.deps = { ...browserDeps(), ...deps };
  }

  get currentPhase(): StationPhase {
    return this.phase;
  }

  get isConnected(): boolean {
    return this.phase === 'connected';
  }

  /** Connect (or reconnect to a new address). Resets backoff. */
  connect(address: StationAddress): void {
    this.teardown('Reconnecting');
    this.address = { ...address };
    this.attempt = 0;
    this.open('connecting');
  }

  /** Close and stop retrying. */
  disconnect(): void {
    this.address = null;
    this.teardown('Disconnected');
    this.setPhase('idle', null);
  }

  /** Skip the backoff wait and try now. */
  retryNow(): void {
    if (this.address && this.phase === 'reconnecting' && this.retryTimer !== null) {
      this.deps.clearTimer(this.retryTimer);
      this.retryTimer = null;
      this.open('reconnecting');
    }
  }

  /** Whether this client wants spectrum frames. Sent on change and on every (re)connect. */
  setSpectrumWanted(on: boolean): void {
    if (on === this.spectrumWanted) return;
    this.spectrumWanted = on;
    if (this.socket && this.phase === 'connected' && this.socketSpectrum !== on) {
      this.socketSpectrum = on;
      this.send({ type: 'subscribe', spectrum: on });
    }
  }

  /** Whether this client wants audio. Sent on change and on every (re)connect. */
  setAudioWanted(on: boolean): void {
    if (on === this.audioWanted) return;
    this.audioWanted = on;
    if (this.socket && this.phase === 'connected') this.send({ type: 'subscribe', audio: on });
  }

  setSettings(patch: StationSettingsPatch): Promise<Ack> {
    return this.request({ type: 'set', params: settingsPatchToWire(patch) });
  }

  startRecording(format: string): Promise<Ack> {
    return this.request({ type: 'record_start', format });
  }

  stopRecording(): Promise<Ack> {
    return this.request({ type: 'record_stop' });
  }

  setSchedule(patch: SchedulePatch): Promise<Ack> {
    return this.request({ type: 'schedule_set', params: schedulePatchToWire(patch) });
  }

  /** Add a satellite to the schedule, or change some of its settings. */
  putScheduledSatellite(noradId: number, patch: Partial<SatelliteSettings>): Promise<Ack> {
    return this.request({ type: 'schedule_satellite', satellite: satelliteToWire(noradId, patch) });
  }

  removeScheduledSatellite(noradId: number): Promise<Ack> {
    return this.request({ type: 'schedule_remove', norad_id: noradId });
  }

  /** `aos` is the wire string from the pass. */
  setPassAction(noradId: number, aos: string, action: PassAction): Promise<Ack> {
    return this.request({ type: 'schedule_pass', norad_id: noradId, aos, action });
  }

  /** Decode a recording on the station. Without a pipeline the station picks its satellite's. */
  decodeRecording(name: string, pipeline?: string): Promise<Ack> {
    return this.request({ type: 'decode_recording', name, ...(pipeline ? { pipeline } : {}) });
  }

  /** Drop a queued decode, or stop the running one. */
  cancelDecode(name: string): Promise<Ack> {
    return this.request({ type: 'decode_cancel', name });
  }

  /** Send a command and resolve with its ack. Rejects on an error reply, timeout or disconnect. */
  request(body: Record<string, unknown>): Promise<Ack> {
    if (!this.socket || this.phase !== 'connected') {
      return Promise.reject(new StationRequestError('Not connected to the station', 'not_connected'));
    }
    const id = this.nextId++;
    return new Promise<Ack>((resolve, reject) => {
      const timer = this.deps.setTimer(() => {
        this.pending.delete(id);
        reject(new StationRequestError('The station did not answer in time', 'timeout'));
      }, REQUEST_TIMEOUT_MS);
      this.pending.set(id, { resolve, reject, timer });
      this.send({ ...body, id });
    });
  }

  // --- internals -----------------------------------------------------------

  private setPhase(phase: StationPhase, retryAtMs: number | null, detail: string | null = null): void {
    this.phase = phase;
    this.events.onPhase(phase, { attempt: this.attempt, retryAtMs, detail });
  }

  private send(msg: Record<string, unknown>): void {
    try {
      this.socket?.send(JSON.stringify(msg));
    } catch {
      // A send on a closing socket: the close handler deals with it.
    }
  }

  private open(phase: 'connecting' | 'reconnecting'): void {
    const address = this.address;
    if (!address) return;
    this.refusal = null;
    this.setPhase(phase, null, phase === 'reconnecting' ? `Retrying ${address.host}:${address.port}` : null);
    let ws: WebSocketLike;
    try {
      ws = this.deps.createSocket(stationWsUrl(address, this.spectrumWanted));
    } catch (err) {
      // Invalid URL or blocked (for example ws:// from an https page).
      this.scheduleReconnect(err instanceof Error ? err.message : 'Could not open a connection');
      return;
    }
    this.socket = ws;
    this.socketSpectrum = this.spectrumWanted;
    ws.binaryType = 'arraybuffer';
    ws.onmessage = (ev) => {
      if (ws === this.socket) this.onData(ev.data);
    };
    ws.onclose = (ev) => {
      if (ws === this.socket) this.onClosed(ev.code, ev.reason);
    };
    ws.onerror = () => {
      /* followed by onclose */
    };
    this.armWatchdog();
  }

  private armWatchdog(): void {
    if (this.watchdogTimer !== null) this.deps.clearTimer(this.watchdogTimer);
    this.watchdogTimer = this.deps.setTimer(() => {
      this.watchdogTimer = null;
      if (!this.socket) return;
      // A dead Wi-Fi link can take minutes to report a close; do not wait for it.
      const ws = this.socket;
      this.detach(ws);
      this.socket = null;
      this.onClosed(0, this.phase === 'connected' ? 'No data from the station for 10 s' : 'The station did not answer');
    }, WATCHDOG_MS);
  }

  private onData(data: unknown): void {
    this.armWatchdog();
    if (data instanceof ArrayBuffer) {
      if (frameKind(data) === FRAME_KIND_AUDIO) {
        const audio = this.audioWanted ? decodeAudioFrame(data) : null;
        if (audio) this.events.onAudio(audio);
        return;
      }
      if (!this.spectrumWanted) return;
      const frame = decodeSpectrumFrame(data);
      if (frame) this.events.onFrame(frame);
      return;
    }
    if (typeof data !== 'string') return;
    const msg = parseServerMessage(data);
    if (!msg) return;
    if (msg.type === 'hello') {
      if (msg.protocol !== STATION_PROTOCOL_VERSION) {
        this.refusal = {
          phase: 'incompatible',
          detail: `The station speaks protocol ${msg.protocol}; this app needs ${STATION_PROTOCOL_VERSION}. Update the older side.`,
        };
        this.socket?.close(1000, 'incompatible');
        return;
      }
      this.attempt = 0;
      this.setPhase('connected', null);
      if (this.socketSpectrum !== this.spectrumWanted) {
        this.socketSpectrum = this.spectrumWanted;
        this.send({ type: 'subscribe', spectrum: this.spectrumWanted });
      }
      // A new connection starts without audio. An older station would reject the request.
      if (this.audioWanted && msg.capabilities.audio) this.send({ type: 'subscribe', audio: true });
    } else if (msg.type === 'ack' || msg.type === 'error') {
      const pending = typeof msg.id === 'number' ? this.pending.get(msg.id) : undefined;
      if (pending && typeof msg.id === 'number') {
        this.pending.delete(msg.id);
        this.deps.clearTimer(pending.timer);
        if (msg.type === 'ack') pending.resolve({ settings: msg.settings, recording: msg.recording, schedule: msg.schedule, decode: msg.decode });
        else pending.reject(new StationRequestError(msg.message, msg.code, msg.field));
        return;
      }
      if (msg.type === 'error' && msg.code === 'unauthorized') {
        this.refusal = { phase: 'unauthorized', detail: 'The station needs a token, or the token is wrong.' };
      } else if (msg.type === 'error' && msg.code === 'forbidden_origin') {
        this.refusal = {
          phase: 'forbidden-origin',
          detail: `The station does not allow this page's origin. Start it with --allow-origin ${globalThis.location?.origin ?? '<this origin>'}.`,
        };
      }
    }
    this.events.onMessage(msg);
  }

  private onClosed(code: number, reason: string): void {
    this.socket = null;
    if (this.watchdogTimer !== null) {
      this.deps.clearTimer(this.watchdogTimer);
      this.watchdogTimer = null;
    }
    this.rejectPending('The connection to the station closed');
    if (!this.address) return;
    const refusal =
      this.refusal ??
      (code === CLOSE_UNAUTHORIZED
        ? { phase: 'unauthorized' as const, detail: 'The station needs a token, or the token is wrong.' }
        : code === CLOSE_FORBIDDEN_ORIGIN
          ? { phase: 'forbidden-origin' as const, detail: "The station does not allow this page's origin." }
          : null);
    if (refusal) {
      this.setPhase(refusal.phase, null, refusal.detail);
      return;
    }
    const wasConnected = this.phase === 'connected';
    const where = `${this.address.host}:${this.address.port}`;
    this.scheduleReconnect(
      reason || (wasConnected ? `Lost the connection to ${where}` : `Could not reach the station at ${where}`),
    );
  }

  private scheduleReconnect(detail: string): void {
    this.attempt += 1;
    const delay = reconnectDelayMs(this.attempt);
    this.setPhase('reconnecting', this.deps.now() + delay, detail);
    this.retryTimer = this.deps.setTimer(() => {
      this.retryTimer = null;
      this.open('reconnecting');
    }, delay);
  }

  private detach(ws: WebSocketLike): void {
    ws.onmessage = null;
    ws.onclose = null;
    ws.onerror = null;
    try {
      ws.close(1000, 'client closing');
    } catch {
      // already closed
    }
  }

  private rejectPending(message: string): void {
    for (const [, p] of this.pending) {
      this.deps.clearTimer(p.timer);
      p.reject(new StationRequestError(message, 'disconnected'));
    }
    this.pending.clear();
  }

  private teardown(message: string): void {
    if (this.retryTimer !== null) this.deps.clearTimer(this.retryTimer);
    if (this.watchdogTimer !== null) this.deps.clearTimer(this.watchdogTimer);
    this.retryTimer = null;
    this.watchdogTimer = null;
    if (this.socket) this.detach(this.socket);
    this.socket = null;
    this.refusal = null;
    this.rejectPending(message);
  }
}
