/**
 * Plays station audio through Web Audio: AudioContext at the station's sample
 * rate, the jitter-buffer worklet, a gain node. Must be started from a click
 * (the browser's autoplay rule). One player per listening session.
 */
import workletUrl from './audio-worklet?worker&url';
import type { BufferStats } from './jitter-buffer';

export interface AudioPlayerEvents {
  onStats(stats: BufferStats): void;
  /** The browser paused or resumed the context (autoplay rule, device change, tab policy). */
  onSuspended(suspended: boolean): void;
}

export interface AudioPlayer {
  push(samples: Float32Array<ArrayBuffer>): void;
  clear(): void;
  /** 0 to 1, already zero when muted. */
  setGain(gain: number): void;
  /** Ask the browser to run the context again. Call from a click. */
  resume(): void;
  close(): void;
}

export const INSECURE_PAGE_MESSAGE =
  'This browser plays audio only on a secure page. Open SatTrack at http://localhost (run it on this computer), not by IP address.';

/** Slider position to gain: squared, so the slider feels even to the ear. */
export function volumeToGain(volume: number, muted: boolean): number {
  return muted ? 0 : volume * volume;
}

/** Starts the context and loads the worklet. Throws with a readable message when audio is unavailable. */
export async function createAudioPlayer(sampleRateHz: number, gain: number, events: AudioPlayerEvents): Promise<AudioPlayer> {
  if (typeof AudioContext === 'undefined') throw new Error('This browser has no Web Audio support.');
  // Created and resumed before any await, while the click still counts.
  const ctx = new AudioContext({ sampleRate: sampleRateHz, latencyHint: 'balanced' });
  if (!ctx.audioWorklet) {
    void ctx.close();
    throw new Error(globalThis.isSecureContext ? 'This browser has no AudioWorklet support.' : INSECURE_PAGE_MESSAGE);
  }
  ctx.onstatechange = () => {
    if (ctx.state !== 'closed') events.onSuspended(ctx.state !== 'running');
  };
  // Not awaited: without a user gesture the promise stays pending.
  ctx.resume().catch(() => undefined);
  try {
    await ctx.audioWorklet.addModule(workletUrl);
  } catch {
    void ctx.close();
    throw new Error('Could not load the audio player.');
  }
  const node = new AudioWorkletNode(ctx, 'station-audio', { numberOfInputs: 0, outputChannelCount: [1] });
  const gainNode = new GainNode(ctx, { gain });
  node.connect(gainNode).connect(ctx.destination);
  node.port.onmessage = (ev: MessageEvent<BufferStats>) => events.onStats(ev.data);
  events.onSuspended(ctx.state !== 'running');
  return {
    push: (samples) => node.port.postMessage(samples, [samples.buffer]),
    clear: () => node.port.postMessage('clear'),
    setGain: (g) => gainNode.gain.setTargetAtTime(g, ctx.currentTime, 0.015),
    resume: () => void ctx.resume().catch(() => undefined),
    close: () => {
      ctx.onstatechange = null;
      node.port.onmessage = null;
      node.disconnect();
      void ctx.close();
    },
  };
}
