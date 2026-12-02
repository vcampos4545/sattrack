import { describe, expect, it } from 'vitest';
import {
  clampVfo,
  parseBandwidthInput,
  autoRange,
  buildPalette,
  clampFreq,
  colorIndex,
  dbTicks,
  dbToY,
  dragCenter,
  formatBytes,
  formatElapsed,
  formatRate,
  frameView,
  freqToX,
  frequencyTicks,
  paintRow,
  parseFrequencyInput,
  recordingBytesPerSecond,
  resampleToColumns,
  smoothRange,
  snapToStep,
  xToFreq,
  yToDb,
} from '../../components/station/spectrum-layout';

describe('frequency <-> pixel', () => {
  const view = frameView(137.9e6, 1.024e6);

  it('maps the band edges and center', () => {
    expect(view).toEqual({ startHz: 137.388e6, spanHz: 1.024e6 });
    expect(freqToX(137.388e6, view, 1024)).toBe(0);
    expect(freqToX(137.9e6, view, 1024)).toBe(512);
    expect(freqToX(138.412e6, view, 1024)).toBe(1024);
    expect(xToFreq(256, view, 1024)).toBe(137.644e6);
  });

  it('round-trips', () => {
    for (const x of [0, 1, 333.5, 700, 1023]) expect(freqToX(xToFreq(x, view, 800), view, 800)).toBeCloseTo(x, 6);
  });
});

describe('dB <-> pixel', () => {
  it('puts max at the top and min at the bottom', () => {
    expect(dbToY(-20, -100, -20, 200)).toBe(0);
    expect(dbToY(-100, -100, -20, 200)).toBe(200);
    expect(dbToY(-60, -100, -20, 200)).toBe(100);
    expect(yToDb(50, -100, -20, 200)).toBe(-40);
  });
});

describe('resampleToColumns', () => {
  const frame = frameView(100e6, 8e6); // 8 bins of 1 MHz: 96..104 MHz

  it('keeps the peak when bins outnumber columns', () => {
    const db = new Float32Array([-90, -90, -90, -10, -90, -90, -90, -80]);
    const out = resampleToColumns(db, frame, frame, new Float32Array(2));
    expect(Array.from(out)).toEqual([-10, -80]);
  });

  it('repeats bins when columns outnumber bins', () => {
    const db = new Float32Array([1, 2, 3, 4, 5, 6, 7, 8]);
    const out = resampleToColumns(db, frame, frame, new Float32Array(16));
    expect(Array.from(out)).toEqual([1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8]);
  });

  it('is identity at one bin per column', () => {
    const db = new Float32Array([1, 2, 3, 4, 5, 6, 7, 8]);
    expect(Array.from(resampleToColumns(db, frame, frame, new Float32Array(8)))).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
  });

  it('shifts a frame from an older center into the current view, NaN where there is no data', () => {
    const db = new Float32Array([1, 2, 3, 4, 5, 6, 7, 8]);
    const view = frameView(102e6, 8e6); // 98..106 MHz: the frame's first 2 MHz are off the left edge
    const out = Array.from(resampleToColumns(db, frame, view, new Float32Array(8)));
    expect(out.slice(0, 6)).toEqual([3, 4, 5, 6, 7, 8]);
    expect(out.slice(6).every(Number.isNaN)).toBe(true);
  });
});

describe('axis ticks', () => {
  it('labels MHz with the decimals the step needs', () => {
    const ticks = frequencyTicks(frameView(137.9e6, 1.024e6), 1000, 90);
    // 1.024 MHz over 1000 px at >= 90 px: 100 kHz step.
    expect(ticks.map((t) => t.label)).toEqual(['137.4', '137.5', '137.6', '137.7', '137.8', '137.9', '138.0', '138.1', '138.2', '138.3', '138.4']);
    expect(ticks[5]!.x).toBeCloseTo(500, 6);
    const fine = frequencyTicks(frameView(137.9e6, 250e3), 1000, 90);
    expect(fine.map((t) => t.label)).toEqual(['137.80', '137.85', '137.90', '137.95', '138.00']);
    expect(fine[1]!.hz - fine[0]!.hz).toBeCloseTo(50e3, 3);
  });

  it('dB grid steps with the range', () => {
    expect(dbTicks(-100, -20)).toEqual([-100, -90, -80, -70, -60, -50, -40, -30, -20]);
    expect(dbTicks(-62, -38)).toEqual([-60, -55, -50, -45, -40]);
    const wide = dbTicks(-200, 0);
    expect(wide[1]! - wide[0]!).toBe(20);
  });
});

describe('color range', () => {
  it('auto range sits under the floor and over the peak', () => {
    const db = new Float32Array(1000).fill(-80);
    db[500] = -20;
    expect(autoRange(db)).toEqual({ min: -90, max: -15 });
    // Pure noise still gets a 40 dB window.
    expect(autoRange(new Float32Array(100).fill(-70))).toEqual({ min: -80, max: -40 });
    expect(autoRange(new Float32Array([Number.NaN]))).toBeNull();
  });

  it('widens fast and narrows slowly', () => {
    const prev = { min: -90, max: -20 };
    const wider = smoothRange(prev, { min: -110, max: 0 });
    expect(wider.min).toBe(-100);
    expect(wider.max).toBe(-10);
    const narrower = smoothRange(prev, { min: -70, max: -40 }, 0.1);
    expect(narrower.min).toBeCloseTo(-88, 6);
    expect(narrower.max).toBeCloseTo(-22, 6);
  });

  it('clamps colors and marks no-data', () => {
    expect(colorIndex(-200, -100, -20)).toBe(0);
    expect(colorIndex(0, -100, -20)).toBe(255);
    expect(colorIndex(-60, -100, -20)).toBe(128);
    expect(colorIndex(Number.NaN, -100, -20)).toBe(-1);
  });

  it('palette runs black to white, opaque', () => {
    const lut = buildPalette();
    expect(lut).toHaveLength(256);
    expect(lut[0]).toBe(0xff000000);
    expect(lut[255]! >>> 0).toBe(0xffffffff);
    expect(Array.from(lut).every((c) => c >>> 24 === 0xff)).toBe(true);
  });

  it('paints a row into the pixel buffer', () => {
    const lut = buildPalette();
    const pixels = new Uint32Array(3 * 2);
    paintRow(new Float32Array([-100, -20, Number.NaN]), pixels, 1, 3, lut, -100, -20);
    expect(pixels[3]).toBe(lut[0]);
    expect(pixels[4]).toBe(lut[255]);
    expect(pixels[5]).toBe(0xff000000);
    expect(pixels[0]).toBe(0);
  });
});

describe('tuning', () => {
  it('drag moves the center opposite to the pointer', () => {
    expect(dragCenter(137.9e6, 100, 1.024e6, 1024)).toBe(137.8e6);
    expect(dragCenter(137.9e6, -512, 1.024e6, 1024)).toBe(138.412e6);
  });

  it('snaps and clamps', () => {
    expect(snapToStep(137_904_321, 1000)).toBe(137_904_000);
    expect(snapToStep(137_905_000, 10_000)).toBe(137_910_000);
    expect(clampFreq(10e6, [24e6, 1766e6])).toBe(24e6);
  });

  it('parses typed frequencies', () => {
    expect(parseFrequencyInput('137.9')).toBe(137_900_000);
    expect(parseFrequencyInput('137.9125 MHz')).toBe(137_912_500);
    expect(parseFrequencyInput('137900 kHz')).toBe(137_900_000);
    expect(parseFrequencyInput('1.6g')).toBe(1_600_000_000);
    expect(parseFrequencyInput('137,900,000 Hz')).toBe(137_900_000);
    expect(parseFrequencyInput('abc')).toBeNull();
    expect(parseFrequencyInput('')).toBeNull();
  });
});

describe('formatting', () => {
  it('formats rates, sizes and durations', () => {
    expect(formatRate(1_024_000)).toBe('1.024 Msps');
    expect(formatRate(250_000)).toBe('250 ksps');
    expect(formatBytes(950)).toBe('950 B');
    expect(formatBytes(12_345_678)).toBe('12.3 MB');
    expect(formatBytes(1_420_000_000)).toBe('1.42 GB');
    expect(formatElapsed(42.9)).toBe('0:42');
    expect(formatElapsed(3729)).toBe('1:02:09');
    expect(recordingBytesPerSecond(2, 1_024_000)).toBe(2_048_000);
  });
});

describe('listening frequency', () => {
  it('keeps the whole filter inside the received band', () => {
    expect(clampVfo(100.1e6, 100e6, 1.024e6, 180_000)).toBe(100.1e6);
    expect(clampVfo(101e6, 100e6, 1.024e6, 180_000)).toBe(100e6 + 422_000);
    expect(clampVfo(99e6, 100e6, 1.024e6, 12_500)).toBe(100e6 - 505_750);
    expect(clampVfo(100.1e6, 100e6, 100_000, 180_000)).toBe(100e6); // no room at all
  });

  it('reads bandwidth in kHz unless a unit says otherwise', () => {
    expect(parseBandwidthInput('12.5')).toBe(12_500);
    expect(parseBandwidthInput('36kHz')).toBe(36_000);
    expect(parseBandwidthInput('0.18 MHz')).toBe(180_000);
    expect(parseBandwidthInput('wide')).toBeNull();
  });
});
