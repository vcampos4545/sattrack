import { describe, expect, it } from 'vitest';
import {
  decodeSpectrumFrame,
  normalizeHost,
  parseRecordingList,
  parseServerMessage,
  recordingDownloadUrl,
  settingsPatchToWire,
  stationWsUrl,
} from '../../services/station/protocol';
import { encodeFrame, WIRE_HELLO, WIRE_SETTINGS } from './frame-fixture';

describe('spectrum frame decoding', () => {
  it('decodes header and int16 centi-dB bins', () => {
    const buf = encodeFrame({ db: [-120, -50.5, 0, 3.21], seq: 9, centerFreqHz: 137.1e6, sampleRateHz: 2.048e6, timestampS: 1700000000.25, fftSize: 4 });
    const f = decodeSpectrumFrame(buf)!;
    expect(f.seq).toBe(9);
    expect(f.centerFreqHz).toBe(137.1e6);
    expect(f.sampleRateHz).toBe(2.048e6);
    expect(f.timestampS).toBe(1700000000.25);
    expect(f.fftSize).toBe(4);
    expect(Array.from(f.db)).toEqual([-120, -50.5, 0, 3.21].map((v) => expect.closeTo(v, 5)));
  });

  it('rejects other kinds, versions, truncated and empty frames', () => {
    expect(decodeSpectrumFrame(encodeFrame({ db: [1], kind: 2 }))).toBeNull();
    expect(decodeSpectrumFrame(encodeFrame({ db: [1], version: 2 }))).toBeNull();
    expect(decodeSpectrumFrame(encodeFrame({ db: [1, 2, 3] }).slice(0, 44))).toBeNull();
    expect(decodeSpectrumFrame(encodeFrame({ db: [] }))).toBeNull();
    expect(decodeSpectrumFrame(new ArrayBuffer(10))).toBeNull();
  });
});

describe('a station from before FM audio was removed', () => {
  it('still says hello; its audio capability and FM settings are ignored', () => {
    const settings = { ...WIRE_SETTINGS, vfo_freq_hz: 137_620_000, demod_mode: 'nfm', demod_bandwidth_hz: 36_000, squelch_db: null };
    const capabilities = { ...WIRE_HELLO.capabilities, audio: { sample_rate_hz: 48000, encoding: 's16le', channels: 1, modes: [] } };
    const msg = parseServerMessage(JSON.stringify({ ...WIRE_HELLO, settings, capabilities, status: { ...WIRE_HELLO.status, audio: { dropped_samples: 3 } } }));
    if (msg?.type !== 'hello') throw new Error('no hello');
    expect(msg.capabilities).not.toHaveProperty('audio');
    expect(Object.keys(msg.settings).sort()).toEqual(
      ['averaging', 'biasTee', 'centerFreqHz', 'fftSize', 'frameRateHz', 'gainDb', 'gainMode', 'ppm', 'sampleRateHz'],
    );
    expect(msg.status).not.toHaveProperty('audioDroppedSamples');
  });
});

describe('server messages', () => {
  it('parses hello into camelCase', () => {
    const msg = parseServerMessage(JSON.stringify(WIRE_HELLO));
    expect(msg?.type).toBe('hello');
    if (msg?.type !== 'hello') return;
    expect(msg.settings).toEqual({
      centerFreqHz: 137_900_000,
      sampleRateHz: 1_024_000,
      gainMode: 'manual',
      gainDb: 33.8,
      ppm: 0,
      biasTee: false,
      fftSize: 2048,
      frameRateHz: 15,
      averaging: 4,
    });
    expect(msg.capabilities.formats.map((f) => f.id)).toEqual(['cu8', 'wav']);
    expect(msg.capabilities.sampleRateRangesHz[1]).toEqual([900001, 3200000]);
    expect(msg.device.gainsDb).toEqual([0, 33.8, 49.6]);
    expect(msg.status?.disk?.freeBytes).toBe(5e9);
  });

  it('parses status (fields at the top level) with an active recording', () => {
    const msg = parseServerMessage(
      JSON.stringify({
        type: 'status',
        clients: 2,
        time: 't',
        streaming: true,
        samples_total: 5,
        recording: { name: 'a.cu8', format: 'cu8', center_freq_hz: 1, sample_rate_hz: 2, started_at: 's', ended_at: null, elapsed_s: 3.5, bytes: 10, samples: 5, dropped_samples: 0, stop_reason: null, buffered_bytes: 0 },
        disk: null,
      }),
    );
    expect(msg).toMatchObject({ type: 'status', status: { clients: 2, recording: { name: 'a.cu8', elapsedS: 3.5 }, disk: null } });
  });

  it('parses ack and error with ids', () => {
    expect(parseServerMessage(JSON.stringify({ type: 'ack', id: 3, settings: WIRE_SETTINGS }))).toMatchObject({ type: 'ack', id: 3, settings: { fftSize: 2048 } });
    expect(parseServerMessage('{"type":"ack","id":4}')).toEqual({ type: 'ack', id: 4, settings: null, recording: null, schedule: null, decode: null });
    expect(parseServerMessage('{"type":"error","id":5,"code":"invalid_setting","message":"bad","field":"ppm"}')).toEqual({
      type: 'error',
      id: 5,
      code: 'invalid_setting',
      message: 'bad',
      field: 'ppm',
    });
  });

  it('returns null for malformed known messages and unknown for new types', () => {
    expect(parseServerMessage('not json')).toBeNull();
    expect(parseServerMessage('{"type":"settings","settings":{"center_freq_hz":"x"}}')).toBeNull();
    expect(parseServerMessage(JSON.stringify({ ...WIRE_HELLO, settings: {} }))).toBeNull();
    expect(parseServerMessage('{"type":"future_thing"}')).toMatchObject({ type: 'unknown' });
  });

  it('parses the recordings list, skipping bad entries', () => {
    const list = parseRecordingList({
      recordings: [
        { name: 'a.cu8', meta_name: 'a.sigmf-meta', format: 'cu8', center_freq_hz: 137.9e6, sample_rate_hz: 1.024e6, size_bytes: 100, sample_count: 50, active: false },
        { nope: true },
      ],
      disk: { free_bytes: 1, total_bytes: 2 },
    });
    expect(list?.recordings).toHaveLength(1);
    expect(list?.recordings[0]).toMatchObject({ name: 'a.cu8', metaName: 'a.sigmf-meta', sizeBytes: 100, sampleCount: 50, droppedSamples: 0 });
    expect(parseRecordingList({})).toBeNull();
  });
});

describe('addresses', () => {
  it('normalizes typed hosts', () => {
    expect(normalizeHost('raspberrypi.local')).toEqual({ host: 'raspberrypi.local', port: null });
    expect(normalizeHost(' http://192.168.1.40:9000/ ')).toEqual({ host: '192.168.1.40', port: 9000 });
    expect(normalizeHost('ws://pi:8765/ws?x=1')).toEqual({ host: 'pi', port: 8765 });
    expect(normalizeHost('[fe80::1]:8765')).toEqual({ host: '[fe80::1]', port: 8765 });
    expect(normalizeHost('fe80::1')).toEqual({ host: '[fe80::1]', port: null });
    expect(normalizeHost('')).toBeNull();
    expect(normalizeHost('pi:99999')).toBeNull();
    expect(normalizeHost('two words')).toBeNull();
  });

  it('builds URLs with the token in the query', () => {
    const a = { host: 'pi.local', port: 8765, token: 'a b&c' };
    expect(stationWsUrl(a, true)).toBe('ws://pi.local:8765/ws?token=a+b%26c&spectrum=1');
    expect(stationWsUrl({ ...a, token: '' }, false)).toBe('ws://pi.local:8765/ws?spectrum=0');
    expect(recordingDownloadUrl(a, 'x y.cu8')).toBe('http://pi.local:8765/api/recordings/x%20y.cu8?token=a%20b%26c');
    expect(recordingDownloadUrl({ ...a, token: '' }, 'x.cu8', true)).toBe('http://pi.local:8765/api/recordings/x.cu8/meta');
  });

  it('sends settings patches in wire names', () => {
    expect(settingsPatchToWire({ centerFreqHz: 1, gainMode: 'auto', biasTee: true, fftSize: undefined })).toEqual({
      center_freq_hz: 1,
      gain_mode: 'auto',
      bias_tee: true,
    });
  });
});
