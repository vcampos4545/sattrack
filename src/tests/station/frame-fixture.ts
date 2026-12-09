/** Build binary spectrum frames exactly as the Python station encodes them. */
export function encodeFrame(opts: {
  db: number[];
  seq?: number;
  centerFreqHz?: number;
  sampleRateHz?: number;
  timestampS?: number;
  fftSize?: number;
  kind?: number;
  version?: number;
}): ArrayBuffer {
  const buf = new ArrayBuffer(40 + opts.db.length * 2);
  const v = new DataView(buf);
  v.setUint8(0, opts.kind ?? 1);
  v.setUint8(1, opts.version ?? 1);
  v.setUint16(2, 40, true);
  v.setUint32(4, opts.seq ?? 0, true);
  v.setFloat64(8, opts.centerFreqHz ?? 137.9e6, true);
  v.setFloat64(16, opts.sampleRateHz ?? 1.024e6, true);
  v.setFloat64(24, opts.timestampS ?? 0, true);
  v.setUint32(32, opts.fftSize ?? opts.db.length, true);
  v.setUint32(36, opts.db.length, true);
  opts.db.forEach((d, i) => v.setInt16(40 + i * 2, Math.round(d * 100), true));
  return buf;
}

export const WIRE_SETTINGS = {
  center_freq_hz: 137_900_000,
  sample_rate_hz: 1_024_000,
  gain_mode: 'manual',
  gain_db: 33.8,
  ppm: 0,
  bias_tee: false,
  fft_size: 2048,
  frame_rate_hz: 15,
  averaging: 4,
};

export const WIRE_HELLO = {
  type: 'hello',
  protocol: 1,
  server: 'sattrack-station 0.1.0',
  capabilities: {
    sample_rates_hz: [250000, 1024000, 2048000],
    sample_rate_ranges_hz: [
      [225001, 300000],
      [900001, 3200000],
    ],
    freq_range_hz: [24000000, 1766000000],
    ppm_range: [-200, 200],
    fft_sizes: [256, 512, 1024, 2048],
    frame_rate_range_hz: [1, 30],
    averaging_range: [1, 32],
    gain_modes: ['manual', 'auto'],
    formats: [
      { id: 'cu8', extension: '.cu8', bytes_per_sample: 2, label: 'cu8' },
      { id: 'wav', extension: '.wav', bytes_per_sample: 4, label: 'WAV' },
    ],
  },
  settings: WIRE_SETTINGS,
  device: { connected: true, error: null, name: 'Simulated RTL-SDR', tuner: 'R820T', gains_db: [0, 33.8, 49.6], supports_bias_tee: true, simulated: true },
  status: {
    type: 'status',
    clients: 1,
    time: '2026-12-01T12:00:00.000Z',
    streaming: true,
    samples_total: 0,
    recording: null,
    disk: { path: '/rec', free_bytes: 5e9, total_bytes: 3e10, min_free_bytes: 5e8 },
  },
};

export const WIRE_SCHEDULE = {
  enabled: true,
  observer: { latitude_deg: 40.015, longitude_deg: -105.27, altitude_m: 1655, label: 'Boulder' },
  lead_s: 10,
  trail_s: 15,
  when_recording: 'wait',
  satellites: [
    {
      norad_id: 57166,
      name: 'METEOR-M2 3',
      enabled: true,
      priority: 60,
      center_freq_hz: 137_900_000,
      sample_rate_hz: 1_024_000,
      format: 'cu8',
      gain_mode: 'manual',
      gain_db: 33.8,
      bias_tee: false,
      min_elevation_deg: 15,
      elements: { epoch: '2026-12-02T06:00:00.000Z', fetched_at: '2026-12-02T08:00:00.000Z', error: null },
    },
  ],
  passes: [
    {
      norad_id: 57166,
      name: 'METEOR-M2 3',
      aos: '2026-12-02T10:00:00.000Z',
      los: '2026-12-02T10:14:00.000Z',
      start: '2026-12-02T09:59:50.000Z',
      stop: '2026-12-02T10:14:15.000Z',
      max_elevation_at: '2026-12-02T10:07:00.000Z',
      max_elevation_deg: 61.2,
      aos_azimuth_deg: 10,
      los_azimuth_deg: 200,
      outcome: 'scheduled',
      reason: null,
      conflict_with: null,
      action: 'auto',
    },
  ],
  recent: [],
};
