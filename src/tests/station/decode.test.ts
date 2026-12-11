import { describe, expect, it } from 'vitest';
import {
  decodeFileUrl,
  parseDecodeList,
  parseDecodeState,
  pipelineLabel,
  recordingStartMs,
} from '../../services/station/decode';
import { parseRecordingList, parseServerMessage } from '../../services/station/protocol';
import { parseSchedule, satelliteToWire, schedulePatchToWire, settingsForNew } from '../../services/station/schedule';
import { applyServerMessage } from '../../stores/station-store';
import { WIRE_HELLO, WIRE_SCHEDULE } from './frame-fixture';

const JOB = {
  id: '2026-12-02_10-00-00_1024000SPS_137900000Hz_METEOR-M2-3_57166',
  name: '2026-12-02_10-00-00_1024000SPS_137900000Hz_METEOR-M2-3_57166.cu8',
  pipeline: 'meteor_m2-x_lrpt',
  format: 'cu8',
  sample_rate_hz: 1_024_000,
  center_freq_hz: 137_900_000,
  automatic: true,
  queued_at: '2026-12-02T10:15:00.000Z',
  satellite_name: 'METEOR-M2 3',
  norad_id: 57166,
};
const WIRE_DECODE = {
  available: true,
  satdump: '/usr/bin/satdump',
  error: null,
  running: { ...JOB, started_at: '2026-12-02T10:15:01.000Z' },
  queue: [{ ...JOB, id: 'b', name: 'b.cs16', automatic: false, satellite_name: null, norad_id: null }, { name: 'no id' }],
  pipelines: [{ id: 'meteor_m2-x_lrpt', label: 'METEOR M2-x LRPT 72k' }, { label: 'no id' }],
};
const WIRE_RESULT = {
  ...JOB,
  status: 'succeeded',
  started_at: '2026-12-02T10:15:01.000Z',
  finished_at: '2026-12-02T10:19:30.000Z',
  exit_code: 0,
  error: null,
  images: ['MSU-MR/msu_mr_rgb_221.png', 'MSU-MR/MSU-MR-1.png', 3],
  raw_deleted: true,
  log_tail: ['Done'],
  has_log: true,
};

describe('decode state', () => {
  it('parses the decoder, its running job and queue', () => {
    const d = parseDecodeState(WIRE_DECODE)!;
    expect(d).toMatchObject({ available: true, satdump: '/usr/bin/satdump', error: null });
    expect(d.running).toMatchObject({ name: JOB.name, pipeline: 'meteor_m2-x_lrpt', automatic: true, noradId: 57166, startedAtMs: Date.UTC(2026, 11, 2, 10, 15, 1) });
    expect(d.queue.map((j) => [j.name, j.automatic, j.satelliteName])).toEqual([['b.cs16', false, null]]);
    expect(d.pipelines).toEqual([{ id: 'meteor_m2-x_lrpt', label: 'METEOR M2-x LRPT 72k' }]);
    expect(parseDecodeState(undefined)).toBeNull();
    expect(parseDecodeState({ available: 'yes' })).toBeNull();
  });

  it('says why when SatDump is missing', () => {
    const d = parseDecodeState({ ...WIRE_DECODE, available: false, satdump: null, error: 'SatDump not found', running: null, queue: [] })!;
    expect(d).toMatchObject({ available: false, satdump: null, error: 'SatDump not found', running: null, queue: [] });
  });

  it('arrives in hello, as its own message and in acks; null from an older station', () => {
    const hello = parseServerMessage(JSON.stringify({ ...WIRE_HELLO, decode: WIRE_DECODE }));
    expect(hello?.type === 'hello' && hello.decode?.available).toBe(true);
    const old = parseServerMessage(JSON.stringify(WIRE_HELLO));
    expect(old?.type === 'hello' && old.decode).toBeNull();
    const msg = parseServerMessage(JSON.stringify({ type: 'decode', decode: WIRE_DECODE }));
    expect(msg?.type).toBe('decode');
    expect(parseServerMessage('{"type":"decode","decode":{}}')).toBeNull();
    expect(parseServerMessage('{"type":"decodes_changed"}')).toEqual({ type: 'decodes_changed' });
    const ack = parseServerMessage(JSON.stringify({ type: 'ack', id: 2, decode: WIRE_DECODE }));
    expect(ack?.type === 'ack' && ack.decode?.running?.name).toBe(JOB.name);
    const decode = parseDecodeState(WIRE_DECODE)!;
    expect(applyServerMessage({ status: null }, { type: 'decode', decode })).toEqual({ decode });
  });
});

describe('decode results', () => {
  it('parses the list, dropping malformed entries and images', () => {
    const list = parseDecodeList({ decodes: [WIRE_RESULT, { status: 'failed' }, { ...WIRE_RESULT, id: 'x', status: 'weird', raw_deleted: false, error: 'SatDump exited with code 3', exit_code: 3, images: [] }] })!;
    expect(list).toHaveLength(2);
    expect(list[0]).toMatchObject({
      id: JOB.id,
      status: 'succeeded',
      satelliteName: 'METEOR-M2 3',
      images: ['MSU-MR/msu_mr_rgb_221.png', 'MSU-MR/MSU-MR-1.png'],
      rawDeleted: true,
      hasLog: true,
      finishedAtMs: Date.UTC(2026, 11, 2, 10, 19, 30),
    });
    expect(list[1]).toMatchObject({ status: 'failed', exitCode: 3, error: 'SatDump exited with code 3', rawDeleted: false });
    expect(parseDecodeList({})).toBeNull();
  });

  it('shows the decode of each recording in the recordings list', () => {
    const decode = { id: 'a', status: 'succeeded', pipeline: 'meteor_m2-x_lrpt', images: 4, raw_deleted: true, error: null };
    const list = parseRecordingList({ recordings: [{ name: 'a.cu8', missing_data: true, decode }, { name: 'b.cu8', decode: null }, { name: 'c.cu8' }] })!;
    expect(list.recordings[0]!.decode).toEqual({ id: 'a', status: 'succeeded', pipeline: 'meteor_m2-x_lrpt', images: 4, rawDeleted: true, error: null });
    expect(list.recordings.slice(1).map((r) => r.decode)).toEqual([null, null]);
  });

  it('builds image URLs with the token in the query, path parts encoded', () => {
    const a = { host: 'pi.local', port: 8765, token: 't&k', secure: false };
    expect(decodeFileUrl(a, 'x y', 'MSU-MR/rgb 1.png')).toBe('http://pi.local:8765/api/decodes/x%20y/files/MSU-MR/rgb%201.png?token=t%26k');
    expect(decodeFileUrl({ ...a, token: '' }, 'x', 'a.png', true)).toBe('http://pi.local:8765/api/decodes/x/files/a.png?download=1');
    expect(decodeFileUrl({ ...a, token: '' }, 'x', 'a.png')).toBe('http://pi.local:8765/api/decodes/x/files/a.png');
    expect(decodeFileUrl({ host: 'pi.ts.net', port: 443, token: '', secure: true }, 'x', 'a.png')).toBe('https://pi.ts.net/api/decodes/x/files/a.png');
  });

  it('reads the start time from a SatDump-style name, and labels pipelines', () => {
    expect(recordingStartMs(JOB.name)).toBe(Date.UTC(2026, 11, 2, 10, 0, 0));
    expect(recordingStartMs('capture.cu8')).toBeNull();
    const pipelines = parseDecodeState(WIRE_DECODE)!.pipelines;
    expect(pipelineLabel('meteor_m2-x_lrpt', pipelines)).toBe('METEOR M2-x LRPT 72k');
    expect(pipelineLabel('custom_pipe', pipelines)).toBe('custom_pipe');
    expect(pipelineLabel(null, pipelines)).toBe('none');
  });
});

describe('decode settings in the schedule', () => {
  it('reads and sends the pipeline and the decode switches', () => {
    const s = parseSchedule({
      ...WIRE_SCHEDULE,
      decode_after_pass: true,
      delete_raw_after_decode: false,
      satellites: [{ ...WIRE_SCHEDULE.satellites[0], decode_pipeline: 'meteor_m2-x_lrpt' }],
    })!;
    expect(s).toMatchObject({ decodeAfterPass: true, deleteRawAfterDecode: false });
    expect(s.satellites[0]!.decodePipeline).toBe('meteor_m2-x_lrpt');
    // An older station sends neither.
    expect(parseSchedule(WIRE_SCHEDULE)).toMatchObject({ decodeAfterPass: false, deleteRawAfterDecode: false, satellites: [{ decodePipeline: null }] });
    expect(satelliteToWire(57166, { decodePipeline: null })).toEqual({ norad_id: 57166, decode_pipeline: null });
    expect(schedulePatchToWire({ decodeAfterPass: false, deleteRawAfterDecode: true })).toEqual({ decode_after_pass: false, delete_raw_after_decode: true });
  });

  it('starts a Meteor with the LRPT pipeline, others with none', () => {
    expect(settingsForNew({ name: 'METEOR-M2 4' }, null, 'cu8')).toMatchObject({ decodePipeline: 'meteor_m2-x_lrpt' });
    expect(settingsForNew({ name: 'ISS (ZARYA)' }, null, 'cu8')).not.toHaveProperty('decodePipeline');
  });
});
