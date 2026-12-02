import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AudioPlayer, AudioPlayerEvents } from '../../services/station/audio/audio-player';
import { volumeToGain } from '../../services/station/audio/audio-player';
import type { AudioCapabilities, StationCapabilities } from '../../services/station/protocol';
import { missingFrames, playbackFrom, setPlayerFactoryForTests, useStationAudioStore } from '../../stores/station-audio-store';
import { DEFAULT_DISPLAY, sanitizeStored, useStationStore } from '../../stores/station-store';
import { encodeAudioFrame, WIRE_HELLO } from './frame-fixture';

const AUDIO: AudioCapabilities = {
  sampleRateHz: 48_000,
  squelchRangeDb: [-120, 0],
  modes: [{ id: 'nfm', label: 'NFM', defaultBandwidthHz: 12_500, bandwidthRangeHz: [3_000, 60_000] }],
};

class FakeSocket {
  static last: FakeSocket;
  binaryType = '';
  onopen = null;
  onclose: ((ev: { code: number; reason: string }) => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onerror = null;
  sent: Record<string, unknown>[] = [];
  constructor() {
    FakeSocket.last = this;
  }
  send(d: string) {
    this.sent.push(JSON.parse(d));
  }
  close() {}
  receive(m: unknown) {
    this.onmessage?.({ data: m instanceof ArrayBuffer ? m : JSON.stringify(m) });
  }
}

class FakePlayer implements AudioPlayer {
  pushed: number[][] = [];
  gains: number[] = [];
  clears = 0;
  closed = false;
  constructor(
    readonly rate: number,
    gain: number,
    readonly events: AudioPlayerEvents,
  ) {
    this.gains.push(gain);
  }
  push(s: Float32Array) {
    this.pushed.push(Array.from(s));
  }
  clear() {
    this.clears++;
  }
  setGain(g: number) {
    this.gains.push(g);
  }
  resume() {}
  close() {
    this.closed = true;
  }
}

let players: FakePlayer[] = [];
const store = () => useStationAudioStore.getState();
const stats = (state: 'buffering' | 'playing') => ({ state, bufferedS: 0.2, targetS: 0.2, underruns: 0, discardedS: 0 });

beforeEach(() => {
  vi.stubGlobal('WebSocket', FakeSocket);
  vi.stubGlobal('fetch', () => Promise.reject(new Error('offline')));
  players = [];
  setPlayerFactoryForTests(async (rate, gain, events) => {
    const p = new FakePlayer(rate, gain, events);
    players.push(p);
    return p;
  });
  useStationStore.setState({ display: DEFAULT_DISPLAY });
  useStationStore.getState().connect({ host: 'pi.local', port: 8765, token: '' });
  FakeSocket.last.receive(WIRE_HELLO);
});

afterEach(() => {
  store().stop();
  useStationStore.getState().disconnect();
  vi.unstubAllGlobals();
});

describe('listening', () => {
  it('subscribes, plays frames, reports level, lost frames and state, and unsubscribes on stop', async () => {
    await store().play();
    expect(players[0]!.rate).toBe(48_000);
    expect(FakeSocket.last.sent.at(-1)).toEqual({ type: 'subscribe', audio: true });
    expect(store().playback).toBe('buffering');
    FakeSocket.last.receive(encodeAudioFrame({ pcm: [0, 16384], seq: 5, levelDb: -33 }));
    FakeSocket.last.receive(encodeAudioFrame({ squelched: true, count: 2, seq: 8 }));
    expect(players[0]!.pushed).toEqual([[0, 0.5], [0, 0]]);
    expect(store()).toMatchObject({ squelched: true, lostFrames: 2 });
    players[0]!.events.onStats(stats('playing'));
    expect(store().playback).toBe('playing');
    players[0]!.events.onSuspended(true);
    expect(store().playback).toBe('blocked');
    players[0]!.events.onSuspended(false);
    expect(store().playback).toBe('playing');

    store().stop();
    expect(FakeSocket.last.sent.at(-1)).toEqual({ type: 'subscribe', audio: false });
    expect(players[0]!.closed).toBe(true);
    expect(store()).toMatchObject({ playback: 'stopped', stats: null, levelDb: null });
  });

  it('applies volume and mute while playing', async () => {
    await store().play();
    useStationStore.getState().setDisplay({ audioVolume: 1 });
    useStationStore.getState().setDisplay({ audioMuted: true });
    expect(players[0]!.gains).toEqual([0.25, 1, 0]);
  });

  it('empties the buffer when the link drops and picks up after the reconnect', async () => {
    vi.useFakeTimers();
    try {
      await store().play();
      FakeSocket.last.receive(encodeAudioFrame({ pcm: [1], seq: 900 }));
      FakeSocket.last.onclose?.({ code: 1006, reason: '' });
      expect(players[0]!.clears).toBe(1);
      expect(store().levelDb).toBeNull();
      vi.advanceTimersByTime(1000);
      FakeSocket.last.receive(WIRE_HELLO);
      expect(FakeSocket.last.sent).toContainEqual({ type: 'subscribe', audio: true });
      FakeSocket.last.receive(encodeAudioFrame({ pcm: [1], seq: 1000 }));
      expect(store().lostFrames).toBe(0);
      expect(players[0]!.pushed).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('stops on disconnect, and a stop while loading closes the late player', async () => {
    await store().play();
    useStationStore.getState().disconnect();
    expect(store().playback).toBe('stopped');
    expect(players[0]!.closed).toBe(true);

    useStationStore.getState().connect();
    FakeSocket.last.receive(WIRE_HELLO);
    const starting = store().play();
    store().stop();
    await starting;
    expect(players[1]!.closed).toBe(true);
    expect(store().playback).toBe('stopped');
  });

  it('reports why audio cannot play', async () => {
    setPlayerFactoryForTests(() => Promise.reject(new Error('no audio here')));
    await store().play();
    expect(store()).toMatchObject({ playback: 'stopped', error: 'no audio here' });
    useStationStore.setState({ capabilities: { ...useStationStore.getState().capabilities, audio: null } as StationCapabilities });
    await store().play();
    expect(store().error).toContain('does not send audio');
    useStationStore.setState({ capabilities: { ...useStationStore.getState().capabilities, audio: AUDIO } as StationCapabilities });
  });
});

describe('helpers', () => {
  it('counts sequence gaps but not a restarted station', () => {
    expect(missingFrames(null, 50)).toBe(0);
    expect(missingFrames(4, 5)).toBe(0);
    expect(missingFrames(4, 7)).toBe(2);
    expect(missingFrames(900, 0)).toBe(0);
  });

  it('maps stats and volume', () => {
    expect(playbackFrom(false, null)).toBe('buffering');
    expect(playbackFrom(true, stats('playing'))).toBe('blocked');
    expect(volumeToGain(0.5, false)).toBe(0.25);
    expect(volumeToGain(0.5, true)).toBe(0);
  });

  it('keeps stored audio preferences in range', () => {
    expect(sanitizeStored({ display: { audioVolume: 7, audioMuted: 'x', clickSets: 'sideways' } }).display).toMatchObject({
      audioVolume: 1,
      audioMuted: false,
      clickSets: 'listen',
    });
  });
});
