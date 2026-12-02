/**
 * AudioWorklet processor for station audio: frames in over the message port,
 * sound out. Bundled on its own (`?worker&url`) and loaded by
 * `audio-player.ts`; everything interesting is in `jitter-buffer.ts`.
 */
import { JitterBuffer } from './jitter-buffer';

// The AudioWorklet global scope, which TypeScript's DOM library leaves out.
declare const sampleRate: number;
declare class AudioWorkletProcessor {
  readonly port: MessagePort;
}
declare function registerProcessor(name: string, ctor: new () => AudioWorkletProcessor): void;

/** Blocks of 128 samples between stats messages: about 8 a second at 48 kHz. */
const STATS_EVERY = 48;

class StationAudioProcessor extends AudioWorkletProcessor {
  private readonly buffer = new JitterBuffer(sampleRate);
  private blocks = 0;

  constructor() {
    super();
    this.port.onmessage = (ev: MessageEvent<Float32Array | 'clear'>) => {
      if (ev.data === 'clear') this.buffer.clear();
      else this.buffer.push(ev.data);
    };
  }

  process(_inputs: Float32Array[][], outputs: Float32Array[][]): boolean {
    const channel = outputs[0]?.[0];
    if (channel) this.buffer.pull(channel);
    if (++this.blocks % STATS_EVERY === 0) this.port.postMessage(this.buffer.stats());
    return true;
  }
}

registerProcessor('station-audio', StationAudioProcessor);
