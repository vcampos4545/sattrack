/**
 * Station view against the real station service running its simulated SDR.
 * Starts `station/.venv/bin/python -m sattrack_station --simulate` on a free
 * port with a temporary recordings directory, so it needs the station's
 * virtualenv (see station/README.md, Development). Skipped without it.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { expect, test } from '@playwright/test';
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

let station: ChildProcess | null = null;
let stationPort = 0;
let recordingsDir = '';

test.describe('station view', () => {
  test.skip(!existsSync(PYTHON), 'station virtualenv not installed (station/README.md)');

  test.beforeAll(async ({ baseURL }) => {
    stationPort = await freePort();
    recordingsDir = mkdtempSync(join(tmpdir(), 'sattrack-e2e-rec-'));
    station = spawn(
      PYTHON,
      ['-m', 'sattrack_station', '--simulate', '--host', '127.0.0.1', '--port', String(stationPort), '--recordings-dir', recordingsDir, '--min-free-mb', '1', '--allow-origin', baseURL!],
      { cwd: STATION_DIR, stdio: 'ignore' },
    );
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

  test('says when the station goes away and comes back', async ({ page }) => {
    await blockCelestrak(page);
    await page.goto('/#station');
    await page.locator('#station-host').fill('127.0.0.1');
    await page.getByLabel('Port').fill(String(stationPort));
    await page.getByRole('button', { name: 'Connect' }).click();
    await expect(page.getByTestId('station-phase')).toHaveText('Connected');

    station!.kill();
    await expect(page.getByTestId('station-phase')).toContainText('Reconnecting');
    station = spawn(
      PYTHON,
      ['-m', 'sattrack_station', '--simulate', '--host', '127.0.0.1', '--port', String(stationPort), '--recordings-dir', recordingsDir, '--min-free-mb', '1', '--allow-origin', new URL(page.url()).origin],
      { cwd: STATION_DIR, stdio: 'ignore' },
    );
    await expect(page.getByTestId('station-phase')).toHaveText('Connected', { timeout: 30_000 });
  });
});
