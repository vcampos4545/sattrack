import { describe, expect, it } from 'vitest';
import { BASE_TARGET_S, JitterBuffer, SLACK_S } from '../../services/station/audio/jitter-buffer';

const RATE = 48_000;
const BLOCK = 128;
const ms = (n: number) => Math.round((RATE * n) / 1000);
const tone = (n: number, value = 0.5) => new Float32Array(n).fill(value);

/** Pull `seconds` of audio in worklet-sized blocks (the last one may be shorter). */
function play(b: JitterBuffer, seconds: number): Float32Array {
  const out = new Float32Array(Math.round(seconds * RATE));
  for (let i = 0; i < out.length; i += BLOCK) b.pull(out.subarray(i, i + BLOCK));
  return out;
}

/** Push in frames of 50 ms, a usual length (64 ms at 1.024 Msps). */
function feed(b: JitterBuffer, samples: Float32Array): void {
  for (let i = 0; i < samples.length; i += ms(50)) b.push(samples.subarray(i, i + ms(50)));
}

describe('JitterBuffer', () => {
  it('is silent until the target is stored, then fades in and plays in order', () => {
    const b = new JitterBuffer(RATE);
    b.push(tone(ms(100)));
    expect(play(b, 0.02).every((v) => v === 0)).toBe(true);
    expect(b.stats()).toMatchObject({ state: 'buffering', underruns: 0 });
    const ramp = Float32Array.from({ length: ms(150) }, (_, i) => i / ms(150));
    feed(b, ramp);
    const out = play(b, 0.2);
    expect(b.stats().state).toBe('playing');
    expect(out[0]).toBe(0);
    expect(out[ms(2)]!).toBeLessThan(0.5);
    expect(out[ms(50)]).toBe(0.5);
    expect(out[ms(100) + 1000]).toBeCloseTo(ramp[1000]!, 6);
  });

  it('counts one underrun when it runs dry, ends without a click, and buffers again before resuming', () => {
    const b = new JitterBuffer(RATE);
    feed(b, tone(ms(250)));
    const out = play(b, 0.4);
    expect(b.stats()).toMatchObject({ state: 'buffering', underruns: 1, bufferedS: 0 });
    // Largest step between neighbouring samples stays small at the fade-out.
    let step = 0;
    for (let i = 1; i < out.length; i++) step = Math.max(step, Math.abs(out[i]! - out[i - 1]!));
    expect(step).toBeLessThan(0.02);
    b.push(tone(ms(50)));
    expect(play(b, 0.01).every((v) => v === 0)).toBe(true);
    feed(b, tone(ms(200)));
    expect(play(b, 0.1).some((v) => v === 0.5)).toBe(true);
    expect(b.stats().underruns).toBe(1);
  });

  it('does not grow latency after a stall that delivers everything at once', () => {
    const b = new JitterBuffer(RATE);
    for (let i = 0; i < 4; i++) b.push(tone(ms(60)));
    play(b, 0.1);
    for (let i = 0; i < 50; i++) b.push(tone(ms(60))); // 3 s late, all together
    const s = b.stats();
    expect(s.bufferedS).toBeLessThanOrEqual(s.targetS + SLACK_S + 1e-9);
    expect(s.discardedS).toBeGreaterThan(2);
    expect(s.underruns).toBe(0);
    expect(play(b, 0.1).some((v) => v === 0.5)).toBe(true);
  });

  it('keeps the newest audio when it discards', () => {
    const b = new JitterBuffer(RATE);
    feed(b, tone(ms(450), 0.1));
    feed(b, tone(ms(500), 0.9));
    const out = play(b, 0.2);
    expect(out[ms(100)]).toBeCloseTo(0.9, 6);
  });

  it('stays bounded over a long run with a source clock 1% fast', () => {
    const b = new JitterBuffer(RATE);
    let max = 0;
    for (let i = 0; i < 2000; i++) {
      b.push(tone(ms(30.3)));
      play(b, 0.03);
      max = Math.max(max, b.stats().bufferedS);
    }
    expect(max).toBeLessThan(BASE_TARGET_S + SLACK_S + 0.05);
    expect(b.stats().underruns).toBe(0);
  });

  it('survives late frames within the target without an underrun', () => {
    const b = new JitterBuffer(RATE);
    for (let i = 0; i < 4; i++) b.push(tone(ms(60)));
    for (let i = 0; i < 100; i++) {
      play(b, 0.12); // two frames arrive together every 120 ms
      b.push(tone(ms(60)));
      b.push(tone(ms(60)));
    }
    expect(b.stats().underruns).toBe(0);
  });

  it('buffers more when frames are long (250 ksps sends 262 ms at a time), and comes back down', () => {
    const b = new JitterBuffer(RATE);
    for (let i = 0; i < 3; i++) b.push(tone(ms(262)));
    expect(b.stats().targetS).toBeCloseTo(0.412, 2);
    play(b, 0.05);
    for (let i = 0; i < 40; i++) {
      b.push(tone(ms(262)));
      play(b, 0.262);
    }
    expect(b.stats().underruns).toBe(0);
    for (let i = 0; i < 400; i++) {
      b.push(tone(ms(27)));
      play(b, 0.027);
    }
    expect(b.stats().targetS).toBeCloseTo(BASE_TARGET_S, 2);
  });

  it('clear drops the audio without counting an underrun, and handles a frame longer than the buffer', () => {
    const b = new JitterBuffer(RATE);
    b.push(tone(ms(300)));
    play(b, 0.01);
    b.clear();
    expect(play(b, 0.05).every((v) => v === 0)).toBe(true);
    expect(b.stats()).toMatchObject({ state: 'buffering', underruns: 0, bufferedS: 0 });
    b.push(tone(RATE * 10));
    expect(b.stats().bufferedS).toBeLessThan(4);
  });
});
