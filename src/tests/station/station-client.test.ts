import { describe, expect, it } from 'vitest';
import {
  RECONNECT_MAX_MS,
  StationClient,
  StationRequestError,
  WATCHDOG_MS,
  reconnectDelayMs,
  type PhaseInfo,
  type StationPhase,
  type WebSocketLike,
} from '../../services/station/station-client';
import type { AudioFrame, ServerMessage, SpectrumFrame } from '../../services/station/protocol';
import { parseSchedule } from '../../services/station/schedule';
import { applyServerMessage, clockOffset } from '../../stores/station-store';
import { encodeAudioFrame, encodeFrame, WIRE_HELLO, WIRE_SCHEDULE, WIRE_SETTINGS } from './frame-fixture';

class FakeSocket implements WebSocketLike {
  binaryType = 'blob';
  onopen: WebSocketLike['onopen'] = null;
  onclose: WebSocketLike['onclose'] = null;
  onmessage: WebSocketLike['onmessage'] = null;
  onerror: WebSocketLike['onerror'] = null;
  sent: Record<string, unknown>[] = [];
  closed: { code?: number; reason?: string } | null = null;
  constructor(readonly url: string) {}
  send(data: string) {
    this.sent.push(JSON.parse(data));
  }
  close(code?: number, reason?: string) {
    this.closed = { code, reason };
  }
  // Test helpers: the server side.
  receive(msg: unknown) {
    this.onmessage?.({ data: typeof msg === 'string' || msg instanceof ArrayBuffer ? msg : JSON.stringify(msg) });
  }
  serverClose(code: number, reason = '') {
    this.onclose?.({ code, reason });
  }
}

/** Manual clock and timer queue. */
function harness() {
  let now = 1_000_000;
  let nextHandle = 1;
  const timers = new Map<number, { at: number; fn: () => void }>();
  const sockets: FakeSocket[] = [];
  const phases: { phase: StationPhase; info: PhaseInfo }[] = [];
  const messages: ServerMessage[] = [];
  const frames: SpectrumFrame[] = [];
  const audio: AudioFrame[] = [];
  const client = new StationClient(
    {
      onPhase: (phase, info) => phases.push({ phase, info }),
      onMessage: (m) => messages.push(m),
      onFrame: (f) => frames.push(f),
      onAudio: (f) => audio.push(f),
    },
    {
      createSocket: (url) => {
        const s = new FakeSocket(url);
        sockets.push(s);
        return s;
      },
      setTimer: (fn, ms) => {
        const h = nextHandle++;
        timers.set(h, { at: now + ms, fn });
        return h;
      },
      clearTimer: (h) => void timers.delete(h as number),
      now: () => now,
    },
  );
  const advance = (ms: number) => {
    const until = now + ms;
    for (;;) {
      const due = [...timers.entries()].filter(([, t]) => t.at <= until).sort((a, b) => a[1].at - b[1].at)[0];
      if (!due) break;
      timers.delete(due[0]);
      now = due[1].at;
      due[1].fn();
    }
    now = until;
  };
  const last = () => sockets[sockets.length - 1]!;
  const phase = () => phases[phases.length - 1]!;
  return { client, sockets, phases, messages, frames, audio, advance, last, phase };
}

const ADDRESS = { host: 'pi.local', port: 8765, token: 'tok' };

describe('StationClient lifecycle', () => {
  it('connects, waits for hello, then reports connected', () => {
    const h = harness();
    h.client.connect(ADDRESS);
    expect(h.phase().phase).toBe('connecting');
    expect(h.last().url).toBe('ws://pi.local:8765/ws?token=tok&spectrum=0');
    expect(h.last().binaryType).toBe('arraybuffer');
    h.last().receive(WIRE_HELLO);
    expect(h.phase().phase).toBe('connected');
    expect(h.messages[0]?.type).toBe('hello');
  });

  it('reconnects with exponential backoff, capped, and resets after success', () => {
    expect([1, 2, 3, 4, 5, 6, 10].map(reconnectDelayMs)).toEqual([1000, 2000, 4000, 8000, RECONNECT_MAX_MS, RECONNECT_MAX_MS, RECONNECT_MAX_MS]);
    const h = harness();
    h.client.connect(ADDRESS);
    h.last().serverClose(1006);
    expect(h.phase().phase).toBe('reconnecting');
    expect(h.phase().info.attempt).toBe(1);
    expect(h.phase().info.detail).toContain('Could not reach the station at pi.local:8765');
    expect(h.sockets).toHaveLength(1);
    h.advance(999);
    expect(h.sockets).toHaveLength(1);
    h.advance(1);
    expect(h.sockets).toHaveLength(2);
    h.last().serverClose(1006);
    expect(h.phase().info.attempt).toBe(2);
    h.advance(2000);
    h.last().receive(WIRE_HELLO);
    expect(h.phase()).toMatchObject({ phase: 'connected', info: { attempt: 0 } });
    // A later drop says the link was lost, and starts again at 1 s.
    h.last().serverClose(1006);
    expect(h.phase().info.detail).toContain('Lost the connection');
    expect(h.phase().info.attempt).toBe(1);
  });

  it('retryNow skips the wait', () => {
    const h = harness();
    h.client.connect(ADDRESS);
    h.last().serverClose(1006);
    h.client.retryNow();
    expect(h.sockets).toHaveLength(2);
  });

  it('stops retrying on a wrong token or forbidden origin', () => {
    const h = harness();
    h.client.connect(ADDRESS);
    h.last().receive({ type: 'error', code: 'unauthorized', message: 'missing or wrong token' });
    h.last().serverClose(4401);
    expect(h.phase().phase).toBe('unauthorized');
    h.advance(60_000);
    expect(h.sockets).toHaveLength(1);

    h.client.connect(ADDRESS);
    h.last().serverClose(4403);
    expect(h.phase().phase).toBe('forbidden-origin');
  });

  it('refuses a station with another protocol version', () => {
    const h = harness();
    h.client.connect(ADDRESS);
    h.last().receive({ ...WIRE_HELLO, protocol: 2 });
    expect(h.last().closed).not.toBeNull();
    h.last().serverClose(1000);
    expect(h.phase().phase).toBe('incompatible');
    expect(h.phase().info.detail).toContain('protocol 2');
  });

  it('treats 10 s of silence as a dead link', () => {
    const h = harness();
    h.client.connect(ADDRESS);
    h.last().receive(WIRE_HELLO);
    h.advance(WATCHDOG_MS - 1);
    h.last().receive({ type: 'status', clients: 1, streaming: true });
    h.advance(WATCHDOG_MS - 1);
    expect(h.phase().phase).toBe('connected');
    h.advance(1);
    expect(h.sockets[0]!.closed).not.toBeNull();
    expect(h.phase().phase).toBe('reconnecting');
    expect(h.phase().info.detail).toContain('No data');
  });

  it('disconnect closes and goes idle without retrying', () => {
    const h = harness();
    h.client.connect(ADDRESS);
    h.last().receive(WIRE_HELLO);
    h.client.disconnect();
    expect(h.phase().phase).toBe('idle');
    expect(h.last().closed).not.toBeNull();
    h.advance(60_000);
    expect(h.sockets).toHaveLength(1);
  });

  it('ignores events from a replaced socket', () => {
    const h = harness();
    h.client.connect(ADDRESS);
    const old = h.last();
    h.client.connect({ ...ADDRESS, host: 'other' });
    old.serverClose(1006);
    expect(h.phase().phase).toBe('connecting');
  });
});

describe('StationClient requests', () => {
  it('matches acks and errors to requests by id', async () => {
    const h = harness();
    h.client.connect(ADDRESS);
    h.last().receive(WIRE_HELLO);
    const ok = h.client.setSettings({ centerFreqHz: 137.1e6 });
    const bad = h.client.setSettings({ ppm: 999 });
    const [first, second] = h.last().sent;
    expect(first).toEqual({ type: 'set', params: { center_freq_hz: 137.1e6 }, id: 1 });
    expect(second?.id).toBe(2);
    h.last().receive({ type: 'error', id: 2, code: 'invalid_setting', message: 'must be -200 to 200', field: 'ppm' });
    h.last().receive({ type: 'ack', id: 1, settings: { ...WIRE_SETTINGS, center_freq_hz: 137.1e6 } });
    await expect(ok).resolves.toMatchObject({ settings: { centerFreqHz: 137.1e6 } });
    await expect(bad).rejects.toMatchObject({ code: 'invalid_setting', field: 'ppm' });
    // Request replies are not forwarded as general messages.
    expect(h.messages.map((m) => m.type)).toEqual(['hello']);
  });

  it('rejects when not connected, on timeout and on disconnect', async () => {
    const h = harness();
    await expect(h.client.startRecording('cu8')).rejects.toBeInstanceOf(StationRequestError);
    h.client.connect(ADDRESS);
    h.last().receive(WIRE_HELLO);
    const slow = h.client.stopRecording();
    h.advance(5_000);
    h.last().receive({ type: 'status', clients: 1, streaming: true }); // link alive, request unanswered
    h.advance(5_000);
    await expect(slow).rejects.toMatchObject({ code: 'timeout' });
    const cut = h.client.startRecording('wav');
    expect(h.last().sent.at(-1)).toMatchObject({ type: 'record_start', format: 'wav' });
    h.last().serverClose(1006);
    await expect(cut).rejects.toMatchObject({ code: 'disconnected' });
  });
});

describe('StationClient schedule commands', () => {
  it('sends wire messages and resolves with the new schedule', async () => {
    const h = harness();
    h.client.connect(ADDRESS);
    h.last().receive(WIRE_HELLO);
    const set = h.client.setSchedule({ enabled: true, observer: null });
    void h.client.putScheduledSatellite(57166, { priority: 70, centerFreqHz: 137.1e6 }).catch(() => {});
    void h.client.removeScheduledSatellite(57166).catch(() => {});
    void h.client.setPassAction(57166, '2026-12-02T10:00:00.000Z', 'skip').catch(() => {});
    expect(h.last().sent).toEqual([
      { type: 'schedule_set', params: { enabled: true, observer: null }, id: 1 },
      { type: 'schedule_satellite', satellite: { norad_id: 57166, priority: 70, center_freq_hz: 137.1e6 }, id: 2 },
      { type: 'schedule_remove', norad_id: 57166, id: 3 },
      { type: 'schedule_pass', norad_id: 57166, aos: '2026-12-02T10:00:00.000Z', action: 'skip', id: 4 },
    ]);
    h.last().receive({ type: 'ack', id: 1, schedule: WIRE_SCHEDULE });
    await expect(set).resolves.toMatchObject({ schedule: { enabled: true, satellites: [{ noradId: 57166 }] } });
  });

  it('asks the station to decode a recording or cancel it, and resolves with the decoder state', async () => {
    const h = harness();
    h.client.connect(ADDRESS);
    h.last().receive(WIRE_HELLO);
    const queued = h.client.decodeRecording('a.cu8');
    void h.client.decodeRecording('b.cs16', 'noaa_apt').catch(() => {});
    void h.client.cancelDecode('a.cu8').catch(() => {});
    expect(h.last().sent).toEqual([
      { type: 'decode_recording', name: 'a.cu8', id: 1 },
      { type: 'decode_recording', name: 'b.cs16', pipeline: 'noaa_apt', id: 2 },
      { type: 'decode_cancel', name: 'a.cu8', id: 3 },
    ]);
    h.last().receive({ type: 'ack', id: 1, decode: { available: true, satdump: '/usr/bin/satdump', error: null, running: null, queue: [{ id: 'a', name: 'a.cu8', pipeline: 'meteor_m2-x_lrpt' }], pipelines: [] } });
    await expect(queued).resolves.toMatchObject({ decode: { available: true, queue: [{ name: 'a.cu8', pipeline: 'meteor_m2-x_lrpt' }] } });
  });
});

describe('StationClient spectrum', () => {
  it('subscribes on change and only delivers frames while wanted', () => {
    const h = harness();
    h.client.connect(ADDRESS);
    h.last().receive(WIRE_HELLO);
    h.last().receive(encodeFrame({ db: [1, 2] }));
    expect(h.frames).toHaveLength(0);
    h.client.setSpectrumWanted(true);
    expect(h.last().sent.at(-1)).toEqual({ type: 'subscribe', spectrum: true });
    h.last().receive(encodeFrame({ db: [1, 2], seq: 4 }));
    h.last().receive(new ArrayBuffer(3)); // garbage is dropped
    expect(h.frames.map((f) => f.seq)).toEqual([4]);
  });

  it('asks for frames in the URL on reconnect, and fixes up a change made while connecting', () => {
    const h = harness();
    h.client.setSpectrumWanted(true);
    h.client.connect(ADDRESS);
    expect(h.last().url).toContain('spectrum=1');
    h.client.setSpectrumWanted(false);
    expect(h.last().sent).toEqual([]);
    h.last().receive(WIRE_HELLO);
    expect(h.last().sent).toEqual([{ type: 'subscribe', spectrum: false }]);
  });
});

describe('StationClient audio', () => {
  it('subscribes on demand, separates audio from spectrum, and stops delivering when unwanted', () => {
    const h = harness();
    h.client.connect(ADDRESS);
    h.last().receive(WIRE_HELLO);
    expect(h.last().sent).toEqual([]);
    h.last().receive(encodeAudioFrame({ pcm: [1] }));
    expect(h.audio).toHaveLength(0);

    h.client.setAudioWanted(true);
    expect(h.last().sent.at(-1)).toEqual({ type: 'subscribe', audio: true });
    h.last().receive(encodeAudioFrame({ pcm: [1, 2], seq: 3 }));
    h.last().receive(encodeFrame({ db: [1, 2] })); // spectrum is not subscribed
    h.last().receive(encodeAudioFrame({ pcm: [1], count: 9 })); // truncated
    expect(h.audio.map((a) => a.seq)).toEqual([3]);
    expect(h.frames).toHaveLength(0);

    h.client.setAudioWanted(false);
    expect(h.last().sent.at(-1)).toEqual({ type: 'subscribe', audio: false });
    h.last().receive(encodeAudioFrame({ pcm: [1] }));
    expect(h.audio).toHaveLength(1);
  });

  it('asks again after a reconnect, but not from a station without audio', () => {
    const h = harness();
    h.client.connect(ADDRESS);
    h.last().receive(WIRE_HELLO);
    h.client.setAudioWanted(true);
    h.last().serverClose(1006);
    h.advance(1000);
    h.last().receive(WIRE_HELLO);
    expect(h.last().sent).toEqual([{ type: 'subscribe', audio: true }]);
    h.last().serverClose(1006);
    h.advance(1000);
    const { audio: _a, ...capabilities } = WIRE_HELLO.capabilities;
    h.last().receive({ ...WIRE_HELLO, capabilities });
    expect(h.last().sent).toEqual([]);
  });
});

describe('applyServerMessage', () => {
  const status = { time: '', streaming: true, samplesTotal: 0, clients: 1, audioDroppedSamples: 0, recording: null, disk: null };
  const rec = { name: 'a.cu8', format: 'cu8', centerFreqHz: 1, sampleRateHz: 1, startedAt: '', endedAt: null, elapsedS: 0, bytes: 0, samples: 0, droppedSamples: 0, stopReason: null, bufferedBytes: null, pass: null };

  it('tracks the recording through start and stop', () => {
    const started = applyServerMessage({ status }, { type: 'recording_started', recording: rec });
    expect(started.status?.recording?.name).toBe('a.cu8');
    const stopped = applyServerMessage({ status: started.status! }, { type: 'recording_stopped', recording: { ...rec, stopReason: 'disk nearly full' } });
    expect(stopped.status?.recording).toBeNull();
    expect(stopped.lastStopped?.stopReason).toBe('disk nearly full');
  });

  it('surfaces unsolicited errors only', () => {
    expect(applyServerMessage({ status }, { type: 'error', id: null, code: 'x', message: 'boom', field: null })).toEqual({ commandError: 'boom' });
    expect(applyServerMessage({ status }, { type: 'error', id: 3, code: 'x', message: 'boom', field: null })).toEqual({});
  });

  it('mirrors the schedule from hello and updates', () => {
    const schedule = parseSchedule(WIRE_SCHEDULE)!;
    expect(applyServerMessage({ status }, { type: 'schedule', schedule })).toEqual({ schedule });
  });
});

describe('clockOffset', () => {
  it('ignores network delay and reports a real difference', () => {
    const now = Date.parse('2026-12-02T12:00:00Z');
    expect(clockOffset('2026-12-02T11:59:59.000Z', now)).toBe(0);
    expect(clockOffset('2026-12-02T12:01:00.000Z', now)).toBe(60_000);
    expect(clockOffset('', now)).toBeNull();
    expect(clockOffset(undefined, now)).toBeNull();
  });
});
