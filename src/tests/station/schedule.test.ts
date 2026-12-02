import { describe, expect, it } from 'vitest';
import { parseRecordingList, parseServerMessage } from '../../services/station/protocol';
import {
  activePass,
  formatCountdown,
  locationFromObserver,
  nextPass,
  parseSchedule,
  presetFor,
  sameLocation,
  satelliteToWire,
  schedulePatchToWire,
  scheduleProblem,
  settingsForNew,
  type ScheduleState,
} from '../../services/station/schedule';
import { WIRE_HELLO, WIRE_SCHEDULE } from './frame-fixture';

const schedule = () => parseSchedule(WIRE_SCHEDULE)!;
const wirePass = WIRE_SCHEDULE.passes[0]!;

describe('schedule parsing', () => {
  it('converts the wire to camelCase and ms', () => {
    const s = schedule();
    expect(s.observer).toEqual({ latitudeDeg: 40.015, longitudeDeg: -105.27, altitudeM: 1655, label: 'Boulder' });
    expect(s).toMatchObject({ enabled: true, leadS: 10, trailS: 15, whenRecording: 'wait' });
    expect(s.satellites[0]).toMatchObject({ noradId: 57166, centerFreqHz: 137.9e6, minElevationDeg: 15, elements: { epochMs: Date.UTC(2026, 11, 2, 6) } });
    expect(s.passes[0]).toMatchObject({ aos: wirePass.aos, aosMs: Date.UTC(2026, 11, 2, 10), startMs: Date.UTC(2026, 11, 2, 9, 59, 50), outcome: 'scheduled' });
  });

  it('drops malformed entries, and is null for an older station', () => {
    const s = parseSchedule({ ...WIRE_SCHEDULE, satellites: [{ norad_id: 'x' }, 3], passes: [{ ...wirePass, aos: 'soon' }, { ...wirePass, outcome: 'new' }], recent: null })!;
    expect(s.satellites).toEqual([]);
    expect(s.passes.map((p) => p.outcome)).toEqual(['skipped']);
    expect(parseSchedule(undefined)).toBeNull();
    const hello = parseServerMessage(JSON.stringify(WIRE_HELLO));
    expect(hello?.type === 'hello' && hello.schedule).toBeNull();
    expect(parseServerMessage('{"type":"schedule","schedule":{}}')).toBeNull();
    expect(parseServerMessage(JSON.stringify({ type: 'schedule', schedule: WIRE_SCHEDULE }))?.type).toBe('schedule');
  });

  it('reads the pass of an automatic recording', () => {
    const pass = { satellite_name: 'METEOR-M2 3', norad_id: 57166, aos: wirePass.aos, los: wirePass.los, max_elevation_deg: 61.2 };
    const list = parseRecordingList({ recordings: [{ name: 'a.cu8', pass }, { name: 'b.cu8', pass: null }, { name: 'c.cu8' }] })!;
    expect(list.recordings[0]!.pass).toEqual({ satelliteName: 'METEOR-M2 3', noradId: 57166, aosMs: Date.UTC(2026, 11, 2, 10), losMs: Date.UTC(2026, 11, 2, 10, 14), maxElevationDeg: 61.2 });
    expect(list.recordings.slice(1).map((r) => r.pass)).toEqual([null, null]);
  });
});

describe('schedule commands', () => {
  it('sends only the given fields in snake_case', () => {
    expect(satelliteToWire(57166, { biasTee: true, gainDb: undefined })).toEqual({ norad_id: 57166, bias_tee: true });
    expect(schedulePatchToWire({ leadS: 5, whenRecording: 'take_over' })).toEqual({ lead_s: 5, when_recording: 'take_over' });
    expect(schedulePatchToWire({ observer: schedule().observer })).toEqual({ observer: WIRE_SCHEDULE.observer });
    expect(schedulePatchToWire({ observer: null })).toEqual({ observer: null });
  });

  it("uses SatTrack's observer as the station location", () => {
    const observer = { latitudeDeg: 51.5, longitudeDeg: -0.1, altitudeM: 30, label: 'London', source: 'manual' as const };
    const at = locationFromObserver(observer);
    expect(at).toEqual({ latitudeDeg: 51.5, longitudeDeg: -0.1, altitudeM: 30, label: 'London' });
    expect(sameLocation(at, observer)).toBe(true);
    expect(sameLocation(at, { ...observer, longitudeDeg: -0.11 })).toBe(false);
    expect(sameLocation(null, observer)).toBe(false);
  });
});

describe('presets', () => {
  it('recognizes Meteor-M2-x by its catalog name', () => {
    for (const name of ['METEOR-M2 3', 'METEOR-M2 4', 'METEOR-M2-3']) expect(presetFor(name)?.settings).toMatchObject({ centerFreqHz: 137.9e6, sampleRateHz: 1_024_000 });
    for (const name of ['METEOR-M2', 'NOAA 19', 'METEOSAT-9']) expect(presetFor(name)).toBeNull();
  });

  it('starts other satellites from the current tuning', () => {
    const receiver = { centerFreqHz: 145.8e6, sampleRateHz: 250_000, gainMode: 'auto' as const, gainDb: 20, biasTee: true };
    expect(settingsForNew({ name: 'ISS (ZARYA)' }, receiver, 'wav')).toEqual({ name: 'ISS (ZARYA)', ...receiver, format: 'wav' });
    expect(settingsForNew({ name: 'METEOR-M2 4' }, receiver, 'wav')).toMatchObject({ centerFreqHz: 137.9e6, format: 'cu8', biasTee: false });
    expect(settingsForNew({ name: 'X' }, null, 'cu8')).toEqual({ name: 'X', format: 'cu8' });
  });
});

describe('what the panel says', () => {
  const withPass = (patch: object): ScheduleState => parseSchedule({ ...WIRE_SCHEDULE, passes: [{ ...wirePass, ...patch }] })!;

  it('finds the active and the next pass', () => {
    const before = Date.UTC(2026, 11, 2, 9);
    expect(nextPass(schedule(), before)?.noradId).toBe(57166);
    expect(nextPass(schedule(), Date.UTC(2026, 11, 2, 10))).toBeNull();
    expect(nextPass(withPass({ outcome: 'skipped' }), before)).toBeNull();
    expect(activePass(schedule())).toBeNull();
    expect(activePass(withPass({ outcome: 'recording' }))?.outcome).toBe('recording');
    expect(activePass(withPass({ outcome: 'waiting' }))?.outcome).toBe('waiting');
  });

  it('formats countdowns', () => {
    expect([0, 900, 65_000, 3_599_000, 7_445_000, -5].map(formatCountdown)).toEqual(['0:00', '0:01', '1:05', '59:59', '2:04:05', '0:00']);
  });

  it('says why nothing would be recorded', () => {
    const s = schedule();
    expect(scheduleProblem(s)).toBeNull();
    expect(scheduleProblem({ ...s, observer: null })).toContain('location');
    expect(scheduleProblem({ ...s, satellites: [] })).toContain('Add a satellite');
    expect(scheduleProblem({ ...s, satellites: [{ ...s.satellites[0]!, enabled: false }] })).toContain('turned off');
    expect(scheduleProblem({ ...s, satellites: [{ ...s.satellites[0]!, elements: { epochMs: null, fetchedAtMs: null, error: 'CelesTrak unreachable' } }] })).toBe('CelesTrak unreachable');
    expect(scheduleProblem({ ...s, satellites: [{ ...s.satellites[0]!, elements: null }] })).toContain('Waiting for orbital elements');
  });
});
