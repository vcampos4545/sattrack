/**
 * Listening to the station's FM audio: play/stop and what playback is doing.
 * Not persisted: a page load never starts sound by itself. Volume and mute
 * live in the station store's display settings, the receiver (frequency,
 * mode, bandwidth, squelch) in the station's shared settings.
 *
 * Audio keeps playing when the Station view is left, until Stop.
 */
import { create } from 'zustand';
import type { AudioFrame } from '../services/station/protocol';
import { createAudioPlayer, volumeToGain, type AudioPlayer, type AudioPlayerEvents } from '../services/station/audio/audio-player';
import type { BufferStats } from '../services/station/audio/jitter-buffer';
import { subscribeAudio, useStationStore } from './station-store';

export type PlaybackState =
  | 'stopped'
  | 'starting'
  /** Waiting for audio: just started, a gap, or the station is away. */
  | 'buffering'
  | 'playing'
  /** The browser holds the sound back until the user clicks. */
  | 'blocked';

export interface StationAudioState {
  playback: PlaybackState;
  stats: BufferStats | null;
  /** Channel level and squelch from the newest frame. */
  levelDb: number | null;
  squelched: boolean;
  /** Frames the network or a slow link lost. */
  lostFrames: number;
  error: string | null;
  play(): Promise<void>;
  stop(): void;
  resume(): void;
}

/** Frames missing between two sequence numbers. A station restart (lower number) is not a loss. */
export function missingFrames(prevSeq: number | null, seq: number): number {
  return prevSeq !== null && seq > prevSeq ? seq - prevSeq - 1 : 0;
}

export function playbackFrom(suspended: boolean, stats: BufferStats | null): PlaybackState {
  if (suspended) return 'blocked';
  return stats?.state === 'playing' ? 'playing' : 'buffering';
}

type PlayerFactory = (sampleRateHz: number, gain: number, events: AudioPlayerEvents) => Promise<AudioPlayer>;
let createPlayer: PlayerFactory = createAudioPlayer;
/** Tests only: play into a fake. */
export function setPlayerFactoryForTests(f: PlayerFactory): void {
  createPlayer = f;
}

interface Session {
  player: AudioPlayer | null;
  unsubscribe: (() => void)[];
}

let session: Session | null = null;

const STOPPED = { playback: 'stopped', stats: null, levelDb: null, squelched: false, lostFrames: 0 } satisfies Partial<StationAudioState>;

function endSession(): void {
  session?.unsubscribe.forEach((u) => u());
  session?.player?.close();
  session = null;
}

export const useStationAudioStore = create<StationAudioState>()((set, get) => ({
  ...STOPPED,
  error: null,

  play: async () => {
    if (session) return;
    const caps = useStationStore.getState().capabilities?.audio;
    if (!caps) {
      set({ error: 'This station does not send audio. Update the station service.' });
      return;
    }
    const mine: Session = { player: null, unsubscribe: [] };
    session = mine;
    set({ ...STOPPED, playback: 'starting', error: null });
    let suspended = false;
    let prevSeq: number | null = null;
    const gain = () => {
      const d = useStationStore.getState().display;
      return volumeToGain(d.audioVolume, d.audioMuted);
    };
    try {
      const player = await createPlayer(caps.sampleRateHz, gain(), {
        onStats: (stats) => session === mine && set({ stats, playback: playbackFrom(suspended, stats) }),
        onSuspended: (s) => {
          suspended = s;
          if (session === mine && mine.player) set({ playback: playbackFrom(suspended, get().stats) });
        },
      });
      if (session !== mine) {
        player.close(); // stopped while loading
        return;
      }
      if (useStationStore.getState().phase === 'idle') {
        player.close(); // disconnected while loading
        get().stop();
        return;
      }
      mine.player = player;
      set({ playback: playbackFrom(suspended, null) });
      mine.unsubscribe.push(
        subscribeAudio((frame: AudioFrame) => {
          const lost = missingFrames(prevSeq, frame.seq);
          prevSeq = frame.seq;
          if (frame.sampleRateHz !== caps.sampleRateHz) return;
          set((s) => ({ levelDb: frame.levelDb, squelched: frame.squelched, lostFrames: s.lostFrames + lost }));
          player.push(frame.samples);
        }),
        useStationStore.subscribe((s, prev) => {
          if (s.display !== prev.display) player.setGain(gain());
          if (s.phase === prev.phase) return;
          if (s.phase === 'idle') get().stop();
          else if (s.phase !== 'connected') {
            prevSeq = null;
            player.clear();
            set({ levelDb: null, squelched: false });
          }
        }),
      );
    } catch (err) {
      if (session !== mine) return;
      endSession();
      set({ ...STOPPED, error: err instanceof Error ? err.message : String(err) });
    }
  },

  stop: () => {
    endSession();
    set({ ...STOPPED, error: null });
  },

  resume: () => session?.player?.resume(),
}));
