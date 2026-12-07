/**
 * Station view against the real station service running its simulated SDR.
 * Starts `station/.venv/bin/python -m sattrack_station --simulate` on a free
 * port with a temporary recordings directory, so it needs the station's
 * virtualenv (see station/README.md, Development). Skipped without it.
 * SatDump is replaced by the station tests' fake, which makes two small images.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { expect, test } from '@playwright/test';
import { degreesLat, degreesLong, ecfToLookAngles, eciToEcf, eciToGeodetic, gstime, json2satrec, propagate, type SatRec } from 'satellite.js';
import { blockCelestrak, useCachedCelestrak } from './celestrak-cache';
import { collectErrors, panel } from './helpers';

const STATION_DIR = resolve(import.meta.dirname, '..', 'station');
const PYTHON = join(STATION_DIR, '.venv', 'bin', 'python');

const freePort = () =>
  new Promise<number>((done, fail) => {
    const srv = createServer();
    srv.once('error', fail);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address() as { port: number };
      srv.close(() => done(port));
    });
  });

/** A Meteor-M2 3 like orbit with a fresh epoch, as CelesTrak's JSON has it. */
const METEOR_OMM = {
  OBJECT_NAME: 'METEOR-M2 3',
  OBJECT_ID: '2023-091A',
  EPOCH: new Date(Date.now() - 6 * 3_600_000).toISOString().slice(0, -1),
  MEAN_MOTION: 14.24057605,
  ECCENTRICITY: 0.0004725,
  INCLINATION: 98.5871,
  RA_OF_ASC_NODE: 27.648,
  ARG_OF_PERICENTER: 52.684,
  MEAN_ANOMALY: 307.4769,
  EPHEMERIS_TYPE: 0,
  CLASSIFICATION_TYPE: 'U',
  NORAD_CAT_ID: 57166,
  ELEMENT_SET_NO: 999,
  REV_AT_EPOCH: 17844,
  BSTAR: 9.5149e-6,
  MEAN_MOTION_DOT: -2.1e-7,
  MEAN_MOTION_DDOT: 0,
} as const;

/** A place the satellite flew over a few minutes ago and that loses it at `losMs`. */
function observerLosingItAt(sat: SatRec, losMs: number): { latitudeDeg: number; longitudeDeg: number } {
  const subpoint = (ms: number) => {
    const g = eciToGeodetic(propagate(sat, new Date(ms))!.position, gstime(new Date(ms)));
    return { latitude: g.latitude, longitude: g.longitude, height: 0 };
  };
  const elevationAtLos = (overheadMs: number) =>
    ecfToLookAngles(subpoint(overheadMs), eciToEcf(propagate(sat, new Date(losMs))!.position, gstime(new Date(losMs)))).elevation;
  let lo = losMs - 15 * 60_000; // set by then
  let hi = losMs; // overhead
  for (let i = 0; i < 40; i++) {
    const mid = (lo + hi) / 2;
    if (elevationAtLos(mid) > 0) hi = mid;
    else lo = mid;
  }
  const at = subpoint(hi);
  return { latitudeDeg: degreesLat(at.latitude), longitudeDeg: degreesLong(at.longitude) };
}

let station: ChildProcess | null = null;
let stationPort = 0;
let recordingsDir = '';

function startStation(origin: string): ChildProcess {
  const satdump = join(recordingsDir, 'bin', 'satdump');
  if (!existsSync(satdump)) {
    mkdirSync(join(recordingsDir, 'bin'));
    writeFileSync(satdump, `#!/bin/sh\nexec "${PYTHON}" "${join(STATION_DIR, 'tests', 'fake_satdump.py')}" "$@"\n`);
    chmodSync(satdump, 0o755);
  }
  return spawn(
    PYTHON,
    ['-m', 'sattrack_station', '--simulate', '--host', '127.0.0.1', '--port', String(stationPort), '--recordings-dir', recordingsDir, '--state-dir', join(recordingsDir, 'state'), '--min-free-mb', '1', '--allow-origin', origin],
    { cwd: STATION_DIR, stdio: 'ignore', env: { ...process.env, SATTRACK_STATION_SATDUMP: satdump } },
  );
}

test.describe('station view', () => {
  test.skip(!existsSync(PYTHON), 'station virtualenv not installed (station/README.md)');

  test.beforeAll(async ({ baseURL }) => {
    stationPort = await freePort();
    recordingsDir = mkdtempSync(join(tmpdir(), 'sattrack-e2e-rec-'));
    // Elements downloaded just now, so the station has no reason to contact CelesTrak.
    const now = Date.now() / 1000;
    mkdirSync(join(recordingsDir, 'state'));
    writeFileSync(
      join(recordingsDir, 'state', 'elements.json'),
      JSON.stringify({ 57166: { omm: METEOR_OMM, fetched_at: now, last_contact: now, last_offline: null, error: null } }),
    );
    station = startStation(baseURL!);
    for (let i = 0; i < 100; i++) {
      try {
        if ((await fetch(`http://127.0.0.1:${stationPort}/api/health`)).ok) return;
      } catch {
        // not up yet
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error('station did not start');
  });

  test.afterAll(() => {
    station?.kill();
    if (recordingsDir) rmSync(recordingsDir, { recursive: true, force: true });
  });

  test('connects, streams the spectrum, tunes, records and deletes', async ({ page }) => {
    const errors = collectErrors(page);
    await useCachedCelestrak(page);
    await page.goto('/#station');

    // No station yet: setup help, and the tracking view is one click away.
    await expect(page.getByText('Ground station receiver')).toBeVisible();
    await page.locator('#station-host').fill('127.0.0.1');
    await page.getByLabel('Port').fill(String(stationPort));
    await page.getByRole('button', { name: 'Connect' }).click();
    await expect(page.getByTestId('station-phase')).toHaveText('Connected');
    await expect(page.getByText('Simulated', { exact: true })).toBeVisible();

    // Spectrum frames arrive and are drawn.
    const spectrum = panel(page, 'Spectrum and waterfall');
    await expect(spectrum.getByText('Waiting for spectrum data…')).toHaveCount(0, { timeout: 10_000 });

    // Tuning: preset button, then the typed field.
    const freq = page.getByLabel('Center frequency, MHz');
    await page.getByRole('button', { name: '137.100' }).click();
    await expect(freq).toHaveValue('137.100000');
    await freq.fill('137.9125');
    await freq.press('Enter');
    await expect(freq).toHaveValue('137.912500');

    // Shift+click at the left quarter moves the center down by about a quarter of the span.
    const box = (await page.getByTestId('spectrum-waterfall').boundingBox())!;
    await page.keyboard.down('Shift');
    await page.mouse.click(box.x + box.width * 0.25, box.y + 40);
    await page.keyboard.up('Shift');
    await expect
      .poll(async () => Number(await freq.inputValue()))
      .toBeCloseTo(137.9125 - 1.024 / 4, 1);

    // Record a short cu8 file.
    await page.getByLabel('Format').selectOption('cu8');
    await page.getByRole('button', { name: 'Start recording' }).click();
    await expect(page.getByTestId('recording-status')).toContainText('Samples');
    await page.waitForTimeout(1500);
    await page.getByRole('button', { name: 'Stop recording' }).click();
    const rows = page.getByTestId('recordings-table').locator('tbody tr');
    await expect(rows).toHaveCount(1);
    await expect(rows.first()).toContainText('cu8');
    await expect(rows.first()).toContainText('1.024 Msps');
    await expect(rows.first().getByRole('link', { name: 'Data' })).toHaveAttribute('href', new RegExp(`127\\.0\\.0\\.1:${stationPort}/api/recordings/.+\\.cu8$`));

    // Delete asks for a second click.
    const del = rows.first().getByRole('button').last();
    await del.click();
    await expect(del).toHaveText('Delete?');
    await del.click();
    await expect(page.getByText('No recordings yet.')).toBeVisible();

    // The tracking dashboard still works, and the header still shows the station.
    await page.getByRole('button', { name: 'Tracking' }).click();
    await expect(panel(page, 'Orbital view')).toBeVisible();
    expect(errors).toEqual([]);
  });

  test('decodes a recording on the station and shows its images', async ({ page }) => {
    const errors = collectErrors(page);
    await blockCelestrak(page);
    await page.goto('/#station');
    await page.locator('#station-host').fill('127.0.0.1');
    await page.getByLabel('Port').fill(String(stationPort));
    await page.getByRole('button', { name: 'Connect' }).click();
    await expect(page.getByTestId('station-phase')).toHaveText('Connected');
    const decoded = panel(page, 'Decoded passes');
    await expect(decoded.getByTestId('satdump-status')).toHaveText('SatDump ready');

    await page.getByLabel('Format').selectOption('cu8');
    await page.getByRole('button', { name: 'Start recording' }).click();
    await expect(page.getByTestId('recording-status')).toContainText('Samples');
    await page.waitForTimeout(1000);
    await page.getByRole('button', { name: 'Stop recording' }).click();
    const row = page.getByTestId('recordings-table').locator('tbody tr').first();
    await expect(row.getByRole('link', { name: 'Data' })).toBeVisible();

    // A manual recording: pick the pipeline. The raw file goes once the images are there.
    await row.getByRole('combobox', { name: /^Decode / }).selectOption('meteor_m2-x_lrpt');
    await expect(row.getByTestId('recording-decode')).toHaveText('decoded, 2 images, raw file deleted');
    await expect(row.getByRole('link', { name: 'Data' })).toHaveCount(0);
    await expect(row.getByRole('link', { name: 'Meta' })).toBeVisible();
    const entry = decoded.getByTestId('decode-entry').first();
    await expect(entry).toContainText('Manual recording');
    await expect(entry).toContainText('METEOR M2-x LRPT 72k');
    await expect(entry).toContainText('Decoded · 2 images');
    const thumbs = entry.getByTestId('decode-thumbnail');
    await expect(thumbs).toHaveCount(2);
    await expect(thumbs.first()).toContainText('msu_mr_rgb_221.png'); // composites first
    await expect.poll(() => thumbs.first().locator('img').evaluate((img: HTMLImageElement) => img.naturalWidth)).toBe(96);

    // Full size, with download; arrows move through the images; Escape closes.
    await thumbs.first().click();
    const viewer = page.getByTestId('decode-viewer');
    await expect(viewer).toContainText('1 / 2');
    await expect(viewer.getByRole('link', { name: 'Download' })).toHaveAttribute('href', /\/api\/decodes\/.+\/files\/MSU-MR\/msu_mr_rgb_221\.png\?download=1$/);
    const download = await page.request.get((await viewer.getByRole('link', { name: 'Download' }).getAttribute('href'))!);
    expect(download.headers()['content-disposition']).toContain('attachment');
    await page.keyboard.press('ArrowRight');
    await expect(viewer).toContainText('MSU-MR/MSU-MR-1.png');
    await page.keyboard.press('Escape');
    await expect(viewer).toHaveCount(0);

    // Deleting the images leaves the recording's sidecar.
    const del = entry.getByRole('button', { name: 'Delete images' });
    await del.click();
    await entry.getByRole('button', { name: 'Delete images?' }).click();
    await expect(decoded.getByTestId('decode-entry')).toHaveCount(0);
    await expect(row.getByRole('link', { name: 'Meta' })).toBeVisible();
    expect(errors).toEqual([]);
  });

  test('plays FM audio from the listening frequency', async ({ page }) => {
    const errors = collectErrors(page);
    await blockCelestrak(page);
    // Tap what reaches the speakers, so the test hears the actual tone.
    await page.addInitScript(() => {
      const connect = AudioNode.prototype.connect as (this: AudioNode, dest: AudioNode, ...rest: number[]) => AudioNode;
      (AudioNode.prototype as unknown as { connect: unknown }).connect = function (this: AudioNode, dest: AudioNode, ...rest: number[]) {
        if (dest instanceof AudioDestinationNode) {
          const analyser = new AnalyserNode(this.context, { fftSize: 8192, smoothingTimeConstant: 0 });
          connect.call(this, analyser);
          (window as unknown as { analyser: AnalyserNode }).analyser = analyser;
        }
        return connect.call(this, dest, ...rest);
      };
    });
    const heard = () =>
      page.evaluate(() => {
        const a = (window as unknown as { analyser: AnalyserNode }).analyser;
        const bins = new Float32Array(a.frequencyBinCount);
        a.getFloatFrequencyData(bins);
        let peak = 0;
        for (let i = 1; i < bins.length; i++) if (bins[i]! > bins[peak]!) peak = i;
        return { hz: (peak * a.context.sampleRate) / a.fftSize, db: bins[peak]! };
      });

    await page.goto('/#station');
    await page.locator('#station-host').fill('127.0.0.1');
    await page.getByLabel('Port').fill(String(stationPort));
    await page.getByRole('button', { name: 'Connect' }).click();
    await expect(page.getByTestId('station-phase')).toHaveText('Connected');
    const center = page.getByLabel('Center frequency, MHz');
    await center.fill('137.9');
    await center.press('Enter');
    await expect(center).toHaveValue('137.900000');

    // A click on the simulated narrowband signal (137.75 MHz) moves the marker, not the center.
    const box = (await page.getByTestId('spectrum-waterfall').boundingBox())!;
    const xOf = (mhz: number) => box.x + box.width * (0.5 + (mhz - 137.9) / 1.024);
    const vfo = page.getByLabel('Listening frequency, MHz');
    await page.mouse.click(xOf(137.75), box.y + 40);
    await expect(vfo).toHaveValue('137.750000');
    await expect(center).toHaveValue('137.900000');
    await expect(page.getByTestId('vfo-marker')).toHaveAttribute('data-hz', '137750000');
    const marker = (await page.getByTestId('vfo-marker').boundingBox())!;
    expect(marker.x + marker.width / 2).toBeCloseTo(xOf(137.75), -1);

    await expect(page.getByTestId('audio-state')).toHaveText('Stopped');
    await page.getByRole('button', { name: 'Play audio' }).click();
    await expect(page.getByTestId('audio-state')).toHaveText('Playing');
    await expect.poll(async () => Math.abs((await heard()).hz - 1000) < 12).toBe(true);

    // Wideband: the other simulated station, typed this time.
    await page.getByRole('button', { name: 'WFM' }).click();
    await expect(page.getByLabel('Filter bandwidth, kHz')).toHaveValue('180');
    await vfo.fill('138.2');
    await vfo.press('Enter');
    await expect.poll(async () => Math.abs((await heard()).hz - 440) < 12).toBe(true);

    // Mute, squelch, stop.
    await page.getByRole('button', { name: 'Mute' }).click();
    await expect.poll(async () => (await heard()).db < -100).toBe(true);
    await page.getByRole('button', { name: 'Mute' }).click();
    await page.getByRole('switch', { name: 'Squelch' }).click();
    const threshold = page.getByLabel('Squelch threshold');
    await threshold.focus();
    await threshold.press('End');
    await expect(page.getByTestId('audio-state')).toHaveText('Playing (squelched)');
    await expect.poll(async () => (await heard()).db < -100).toBe(true);
    await page.getByRole('switch', { name: 'Squelch' }).click();
    await expect.poll(async () => Math.abs((await heard()).hz - 440) < 12).toBe(true);
    await expect(page.getByTestId('audio-stats')).toContainText('underruns 0');

    await page.getByRole('button', { name: 'Stop audio' }).click();
    await expect(page.getByTestId('audio-state')).toHaveText('Stopped');
    expect(errors).toEqual([]);
  });

  test('records a scheduled pass on its own until LOS', async ({ page }) => {
    const errors = collectErrors(page);
    await useCachedCelestrak(page);
    const losMs = Date.now() + 45_000;
    const observer = observerLosingItAt(json2satrec(METEOR_OMM as unknown as Parameters<typeof json2satrec>[0]), losMs);
    await page.addInitScript(
      (location) => localStorage.setItem('sattrack.observer.v1', JSON.stringify({ state: { location }, version: 1 })),
      { ...observer, altitudeM: 0, label: 'Test site', source: 'manual' },
    );
    await page.goto('/#station');
    await page.locator('#station-host').fill('127.0.0.1');
    await page.getByLabel('Port').fill(String(stationPort));
    await page.getByRole('button', { name: 'Connect' }).click();
    const schedule = panel(page, 'Automatic recording');
    await expect(schedule.getByTestId('schedule-now')).toContainText('Automatic recording is off');

    // Location from SatTrack, a Meteor from the catalog with its LRPT preset, no margins.
    await schedule.getByRole('button', { name: "Use SatTrack's observer location" }).click();
    await expect(schedule.getByTestId('schedule-location')).toContainText('Test site');
    await schedule.getByLabel('Add a satellite to the schedule').fill('57166');
    await schedule.getByRole('button', { name: /Schedule METEOR-M2 3/ }).click();
    const sat = schedule.getByTestId('schedule-sat-57166');
    await expect(sat.getByLabel('frequency, MHz')).toHaveValue('137.9000');
    await expect(sat.getByLabel('sample rate')).toHaveValue('1024000');
    const trail = schedule.getByLabel('Seconds after LOS');
    await trail.fill('0');
    await trail.press('Enter');
    await expect(schedule.getByTestId('schedule-pass').first()).toContainText('in progress');

    // Listen elsewhere first: the pass retunes and the tuning comes back.
    const center = page.getByLabel('Center frequency, MHz');
    await center.fill('137.1');
    await center.press('Enter');
    await expect(center).toHaveValue('137.100000');
    await schedule.getByRole('switch', { name: 'Automatic recording' }).click();
    await expect(schedule.getByTestId('schedule-now')).toContainText('Recording METEOR-M2 3');
    await expect(schedule.getByTestId('los-countdown')).toHaveText(/^0:\d\d$/);
    await expect(center).toHaveValue('137.900000');
    await expect(page.getByRole('button', { name: 'Stop automatic recording' })).toBeVisible();
    await center.fill('137.5');
    await center.press('Enter');
    await expect(page.getByRole('alert').filter({ hasText: 'being recorded automatically' })).toBeVisible();

    // A reload changes nothing on the Pi.
    await page.reload();
    await expect(schedule.getByTestId('schedule-now')).toContainText('Recording METEOR-M2 3');

    // LOS: it stops by itself, and the list says what it was.
    await expect(schedule.getByTestId('schedule-now')).not.toContainText('Recording METEOR-M2 3', { timeout: 60_000 });
    expect(Math.abs(Date.now() - losMs)).toBeLessThan(5_000);
    await expect(center).toHaveValue('137.100000');
    await schedule.getByText('Recent passes (1)').click();
    await expect(schedule.getByTestId('schedule-recent')).toContainText('recorded');
    const row = page.getByTestId('recordings-table').locator('tbody tr').first();
    await expect(row).toContainText('Auto METEOR-M2 3');
    await expect(row.getByRole('link', { name: 'Meta' })).toHaveAttribute('href', /_METEOR-M2-3_57166\.cu8\/meta$/);

    // The Pi decodes the pass with its satellite's pipeline (LRPT from the preset) and deletes the raw file.
    await expect(sat.getByLabel('decode with')).toHaveValue('meteor_m2-x_lrpt');
    await expect(row.getByTestId('recording-decode')).toHaveText('decoded, 2 images, raw file deleted');
    await expect(row.getByRole('link', { name: 'Data' })).toHaveCount(0);
    const entry = panel(page, 'Decoded passes').getByTestId('decode-entry').first();
    await expect(entry).toContainText('METEOR-M2 3');
    await expect(entry.getByTestId('decode-thumbnail')).toHaveCount(2);

    // Leave the station as it was.
    await schedule.getByRole('switch', { name: 'Automatic recording' }).click();
    await expect(schedule.getByTestId('schedule-now')).toContainText('Automatic recording is off');
    expect(errors).toEqual([]);
  });

  test('says when the station goes away and comes back', async ({ page }) => {
    await blockCelestrak(page);
    await page.goto('/#station');
    await page.locator('#station-host').fill('127.0.0.1');
    await page.getByLabel('Port').fill(String(stationPort));
    await page.getByRole('button', { name: 'Connect' }).click();
    await expect(page.getByTestId('station-phase')).toHaveText('Connected');

    station!.kill();
    await expect(page.getByTestId('station-phase')).toContainText('Reconnecting');
    station = startStation(new URL(page.url()).origin);
    await expect(page.getByTestId('station-phase')).toHaveText('Connected', { timeout: 30_000 });
  });
});
