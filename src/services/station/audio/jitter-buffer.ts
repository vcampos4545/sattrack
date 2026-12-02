/**
 * Audio buffer between the network (frames arrive in bursts, sometimes late)
 * and the sound card (which takes 128 samples at a steady pace). Runs inside
 * the AudioWorklet; no browser APIs, so it is tested as plain code.
 *
 * - Starts, and restarts after running dry, only once `target` seconds are
 *   stored, so one late frame does not turn into a string of clicks.
 * - Above `target + SLACK_S` it discards the oldest audio down to `target`.
 *   A stall that delivers everything late, or a Pi clock that runs slightly
 *   fast, therefore never leaves the sound permanently behind.
 * - Every jump (start, dry, discard) is faded so it does not click.
 *
 * Audio comes in bursts as long as the Pi's USB transfers (27 ms at 2.4 Msps,
 * 262 ms at 250 ksps), so the target follows the longest recent frame.
 */

export const BASE_TARGET_S = 0.2;
export const SLACK_S = 0.3;
/** Margin over one frame, so the next frame may be this late. */
const FRAME_MARGIN_S = 0.15;
const FADE_S = 0.005;
/** Hard limit on stored audio, whatever the target. */
const CAPACITY_S = 4;

export type BufferState = 'buffering' | 'playing';

export interface BufferStats {
  state: BufferState;
  bufferedS: number;
  targetS: number;
  /** Times playback ran out of audio. */
  underruns: number;
  /** Seconds discarded to stay close to live. */
  discardedS: number;
}

export class JitterBuffer {
  private readonly ring: Float32Array;
  private readonly fadeLen: number;
  private read = 0;
  private size = 0;
  private target: number;
  private state: BufferState = 'buffering';
  private fadeIn = 0;
  private underruns = 0;
  private discarded = 0;

  constructor(private readonly rate: number) {
    this.ring = new Float32Array(Math.ceil(rate * CAPACITY_S));
    this.fadeLen = Math.max(1, Math.round(rate * FADE_S));
    this.target = Math.round(rate * BASE_TARGET_S);
  }

  push(samples: Float32Array): void {
    const cap = this.ring.length;
    const n = Math.min(samples.length, cap);
    const frameTarget = Math.max(BASE_TARGET_S * this.rate, n + FRAME_MARGIN_S * this.rate);
    // Up at once, down slowly: frame lengths alternate around their average.
    this.target = Math.round(Math.min(cap / 2, frameTarget >= this.target ? frameTarget : this.target + (frameTarget - this.target) * 0.05));
    if (this.size + n > cap) this.drop(this.size + n - cap);
    let w = (this.read + this.size) % cap;
    for (let i = samples.length - n; i < samples.length; i++) {
      this.ring[w] = samples[i]!;
      if (++w === cap) w = 0;
    }
    this.size += n;
    if (this.size > this.target + SLACK_S * this.rate) this.drop(this.size - this.target);
  }

  /** Fill `out` with the next audio, or silence while buffering. */
  pull(out: Float32Array): void {
    if (this.state === 'buffering') {
      if (this.size < this.target) {
        out.fill(0);
        return;
      }
      this.state = 'playing';
      this.fadeIn = this.fadeLen;
    }
    const n = Math.min(out.length, this.size);
    for (let i = 0; i < n; i++) {
      let v = this.ring[this.read]!;
      if (this.fadeIn > 0) v *= 1 - this.fadeIn-- / this.fadeLen;
      out[i] = v;
      if (++this.read === this.ring.length) this.read = 0;
    }
    this.size -= n;
    if (n < out.length) {
      // Dry: fade out what there is, then wait for the target again.
      const fade = Math.min(n, this.fadeLen);
      for (let i = 0; i < fade; i++) out[n - 1 - i]! *= i / fade;
      out.fill(0, n);
      this.state = 'buffering';
      this.underruns++;
    }
  }

  /** Forget stored audio (stopped, or the station went away) without counting an underrun. */
  clear(): void {
    this.size = 0;
    this.read = 0;
    this.state = 'buffering';
    this.fadeIn = 0;
  }

  stats(): BufferStats {
    return {
      state: this.state,
      bufferedS: this.size / this.rate,
      targetS: this.target / this.rate,
      underruns: this.underruns,
      discardedS: this.discarded / this.rate,
    };
  }

  private drop(n: number): void {
    const k = Math.min(n, this.size);
    this.read = (this.read + k) % this.ring.length;
    this.size -= k;
    this.discarded += k;
    this.fadeIn = this.fadeLen;
  }
}
