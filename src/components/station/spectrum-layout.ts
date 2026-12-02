/**
 * Spectrum and waterfall mapping math: frequency <-> pixel, dB <-> pixel and
 * color, bin resampling, axis ticks, auto range, and tuning helpers. Pure
 * functions, tested in src/tests/station/spectrum-layout.test.ts.
 *
 * Conventions. A view spans [startHz, startHz + spanHz) across `width`
 * pixels; pixel column j covers [startHz + j*span/width, startHz + (j+1)*span/width).
 * An FFT frame of n bins (lowest frequency first) covers
 * [center - rate/2, center + rate/2), bin i centered at center + (i - n/2) * rate/n,
 * so bin i covers [center - rate/2 + i*rate/n, ... + rate/n).
 */

export interface FreqView {
  startHz: number;
  spanHz: number;
}

/** The band an FFT frame covers. */
export function frameView(centerHz: number, sampleRateHz: number): FreqView {
  return { startHz: centerHz - sampleRateHz / 2, spanHz: sampleRateHz };
}

export function freqToX(hz: number, view: FreqView, width: number): number {
  return ((hz - view.startHz) / view.spanHz) * width;
}

export function xToFreq(x: number, view: FreqView, width: number): number {
  return view.startHz + (x / width) * view.spanHz;
}

/** dB to a y pixel: `dbMax` at the top (0), `dbMin` at the bottom (height). Not clamped. */
export function dbToY(db: number, dbMin: number, dbMax: number, height: number): number {
  return ((dbMax - db) / (dbMax - dbMin)) * height;
}

export function yToDb(y: number, dbMin: number, dbMax: number, height: number): number {
  return dbMax - (y / height) * (dbMax - dbMin);
}

/**
 * Resample FFT bins (covering `frame`) onto `out.length` pixel columns of
 * `view`. Where a column holds several bins it takes their maximum, so a
 * narrow carrier never disappears between pixels; where a bin spans several
 * columns each column takes the bin under its center. Columns outside the
 * frame's band get NaN (no data).
 */
export function resampleToColumns(db: Float32Array, frame: FreqView, view: FreqView, out: Float32Array): Float32Array {
  const n = db.length;
  const w = out.length;
  const binHz = frame.spanHz / n;
  const colHz = view.spanHz / w;
  for (let j = 0; j < w; j++) {
    const lo = view.startHz + j * colHz;
    const hi = lo + colHz;
    // Bins whose span overlaps [lo, hi).
    let first = Math.floor((lo - frame.startHz) / binHz);
    let last = Math.ceil((hi - frame.startHz) / binHz) - 1;
    if (last < 0 || first > n - 1) {
      out[j] = Number.NaN;
      continue;
    }
    if (colHz <= binHz) {
      // Upsampling: the bin under the column center.
      const c = Math.floor((lo + colHz / 2 - frame.startHz) / binHz);
      out[j] = c >= 0 && c < n ? db[c]! : Number.NaN;
      continue;
    }
    first = Math.max(0, first);
    last = Math.min(n - 1, last);
    let m = -Infinity;
    for (let i = first; i <= last; i++) if (db[i]! > m) m = db[i]!;
    out[j] = m;
  }
  return out;
}

export interface FreqTick {
  hz: number;
  x: number;
  label: string;
}

/** Tick step from 1, 2, 5 x 10^k so ticks are at least `minSpacingPx` apart. */
export function niceStep(spanHz: number, width: number, minSpacingPx: number): number {
  const raw = (spanHz * minSpacingPx) / Math.max(width, 1);
  const pow = 10 ** Math.floor(Math.log10(raw));
  for (const m of [1, 2, 5, 10]) if (m * pow >= raw) return m * pow;
  return 10 * pow;
}

/** Frequency axis ticks in MHz, labeled with just enough decimals for the step. */
export function frequencyTicks(view: FreqView, width: number, minSpacingPx = 90): FreqTick[] {
  if (!(view.spanHz > 0) || !(width > 0)) return [];
  const step = niceStep(view.spanHz, width, minSpacingPx);
  const decimals = Math.max(0, Math.ceil(-Math.log10(step / 1e6) - 1e-9));
  const ticks: FreqTick[] = [];
  const end = view.startHz + view.spanHz;
  for (let hz = Math.ceil(view.startHz / step) * step; hz <= end + 1e-6; hz += step) {
    const x = freqToX(hz, view, width);
    if (x < 0 || x > width) continue;
    ticks.push({ hz, x, label: (hz / 1e6).toFixed(decimals) });
  }
  return ticks;
}

/** dB grid lines: every 10 dB, or 5 / 20 dB for narrow / wide ranges. */
export function dbTicks(dbMin: number, dbMax: number): number[] {
  const span = dbMax - dbMin;
  const step = span <= 30 ? 5 : span <= 120 ? 10 : 20;
  const out: number[] = [];
  for (let v = Math.ceil(dbMin / step) * step; v <= dbMax; v += step) out.push(v);
  return out;
}

export interface DbRange {
  min: number;
  max: number;
}

/**
 * Display range from one frame: the bottom sits 10 dB under the noise floor
 * (20th percentile of bins) and the top 5 dB over the strongest bin, but at
 * least 30 dB above the floor so pure noise does not fill the whole scale.
 */
export function autoRange(db: Float32Array): DbRange | null {
  const vals = Array.from(db).filter((v) => Number.isFinite(v));
  if (vals.length === 0) return null;
  vals.sort((a, b) => a - b);
  const floor = vals[Math.floor(vals.length * 0.2)]!;
  const peak = vals[vals.length - 1]!;
  const min = floor - 10;
  return { min, max: Math.max(peak + 5, min + 40) };
}

/** Move a displayed range toward a target: quick to widen, slow to narrow, so it does not pump. */
export function smoothRange(prev: DbRange | null, target: DbRange, alpha = 0.1): DbRange {
  if (!prev) return target;
  const lerp = (a: number, b: number, k: number) => a + (b - a) * k;
  return {
    min: target.min < prev.min ? lerp(prev.min, target.min, 0.5) : lerp(prev.min, target.min, alpha),
    max: target.max > prev.max ? lerp(prev.max, target.max, 0.5) : lerp(prev.max, target.max, alpha),
  };
}

/**
 * Waterfall palette, 256 RGBA entries packed little-endian into Uint32 (the
 * byte order of ImageData on every browser platform): black, blue, cyan,
 * yellow, red, white, like SDR++'s default.
 */
export function buildPalette(): Uint32Array {
  const stops: [number, [number, number, number]][] = [
    [0, [0, 0, 0]],
    [0.2, [0, 0, 145]],
    [0.4, [0, 160, 230]],
    [0.6, [235, 225, 30]],
    [0.8, [230, 40, 20]],
    [1, [255, 255, 255]],
  ];
  const lut = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    const t = i / 255;
    let k = 0;
    while (k < stops.length - 2 && t > stops[k + 1]![0]) k++;
    const [t0, c0] = stops[k]!;
    const [t1, c1] = stops[k + 1]!;
    const f = (t - t0) / (t1 - t0);
    const [r, g, b] = c0.map((c, idx) => Math.round(c + (c1[idx]! - c) * f)) as [number, number, number];
    lut[i] = (255 << 24) | (b << 16) | (g << 8) | r;
  }
  return lut;
}

/** Palette index for a dB value in [dbMin, dbMax], clamped to 0..255. NaN (no data) gives -1. */
export function colorIndex(db: number, dbMin: number, dbMax: number): number {
  if (Number.isNaN(db)) return -1;
  const t = (db - dbMin) / (dbMax - dbMin);
  return t <= 0 ? 0 : t >= 1 ? 255 : Math.round(t * 255);
}

/** Write one waterfall row (columns already resampled) into `pixels` at row `y`. */
export function paintRow(
  columns: Float32Array,
  pixels: Uint32Array,
  y: number,
  width: number,
  palette: Uint32Array,
  dbMin: number,
  dbMax: number,
): void {
  const base = y * width;
  const noData = 0xff000000; // opaque black
  for (let x = 0; x < width; x++) {
    const i = colorIndex(columns[x]!, dbMin, dbMax);
    pixels[base + x] = i < 0 ? noData : palette[i]!;
  }
}

// --- tuning ------------------------------------------------------------------

export function snapToStep(hz: number, stepHz: number): number {
  return stepHz > 0 ? Math.round(hz / stepHz) * stepHz : Math.round(hz);
}

export function clampFreq(hz: number, range: [number, number]): number {
  return Math.min(range[1], Math.max(range[0], hz));
}

/** Nearest listening frequency to `hz` whose filter lies inside the received band (the station refuses others). */
export function clampVfo(hz: number, centerHz: number, sampleRateHz: number, bandwidthHz: number): number {
  const room = Math.max(0, Math.floor((sampleRateHz - bandwidthHz) / 2));
  return Math.round(clampFreq(hz, [centerHz - room, centerHz + room]));
}

/** Filter bandwidth as typed: plain numbers are kHz, units are honored. Returns Hz, or null if unreadable. */
export function parseBandwidthInput(text: string): number | null {
  return parseFrequencyInput(/[a-z]/i.test(text) ? text : `${text} kHz`);
}

/** New center after dragging the display by `dxPx`: dragging right moves the band right, so the center goes down. */
export function dragCenter(startCenterHz: number, dxPx: number, spanHz: number, width: number): number {
  return startCenterHz - (dxPx / width) * spanHz;
}

/**
 * Parse a typed frequency. Plain numbers are MHz; `k`/`kHz`, `M`/`MHz`,
 * `G`/`GHz` and `Hz` suffixes are honored. Returns Hz, or null if unreadable.
 */
export function parseFrequencyInput(text: string): number | null {
  const m = /^\s*([0-9]*\.?[0-9]+)\s*(hz|k|khz|m|mhz|g|ghz)?\s*$/i.exec(text.replace(/,/g, ''));
  if (!m) return null;
  const v = Number(m[1]);
  const unit = (m[2] ?? 'mhz').toLowerCase();
  const mult = unit === 'hz' ? 1 : unit.startsWith('k') ? 1e3 : unit.startsWith('g') ? 1e9 : 1e6;
  const hz = Math.round(v * mult);
  return Number.isFinite(hz) ? hz : null;
}

/** `137.900000` style MHz with Hz resolution. */
export function formatMHz(hz: number, decimals = 6): string {
  return (hz / 1e6).toFixed(decimals);
}

/** `1.024 Msps`, `250 ksps`. */
export function formatRate(sps: number): string {
  return sps >= 1e6 ? `${+(sps / 1e6).toFixed(3)} Msps` : `${+(sps / 1e3).toFixed(1)} ksps`;
}

/** Bytes per second a recording of this format writes at this sample rate (header excluded). */
export function recordingBytesPerSecond(bytesPerSample: number, sampleRateHz: number): number {
  return bytesPerSample * sampleRateHz;
}

/** `950 B`, `12.3 MB`, `1.42 GB` (decimal units, as disk sizes are sold). */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes)) return '--';
  const units = ['B', 'kB', 'MB', 'GB', 'TB'];
  let v = bytes;
  let u = 0;
  while (Math.abs(v) >= 1000 && u < units.length - 1) {
    v /= 1000;
    u++;
  }
  return u === 0 ? `${Math.round(v)} B` : `${v.toFixed(v < 10 ? 2 : v < 100 ? 1 : 0)} ${units[u]}`;
}

/** `0:42`, `12:05`, `1:02:09` */
export function formatElapsed(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const ss = String(s % 60).padStart(2, '0');
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`;
}
