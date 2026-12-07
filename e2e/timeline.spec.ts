/**
 * Pass timeline of the Tracked list in a real browser with real CelesTrak
 * data: one row per tracked object, pass blocks with a hover tooltip, and a
 * click that selects the satellite and pass like a schedule row. The
 * ground-track globe draws the whole list while "Tracked only" is on.
 */
import { expect, test } from '@playwright/test';
import { useCachedCelestrak } from './celestrak-cache';
import { collectErrors, panel } from './helpers';

// ISS, CSS, METEOR-M2 3, NOAA 20, METOP-B, METOP-C, GOES 18 (geostationary, never rises from the default observer).
const TRACKED = [25544, 48274, 57166, 43013, 38771, 43689, 51850];

test('shows one row per tracked object with clickable pass blocks', async ({ page }, testInfo) => {
  const errors = collectErrors(page);
  await useCachedCelestrak(page);
  await page.addInitScript((ids) => {
    localStorage.setItem('sattrack.satellites.v1', JSON.stringify({ state: { trackedIds: ids, trackedOnly: true }, version: 2 }));
  }, TRACKED);
  await page.goto('/');

  const timeline = panel(page, 'Pass timeline');
  await expect(timeline).toBeVisible();
  const rows = timeline.getByTestId('timeline-row');
  // Every tracked object the catalog knows gets a row, passes or not.
  const summary = panel(page, 'Upcoming passes').getByTestId('tracked-pass-summary');
  await expect(summary).toHaveText(/^\d+ objects · \d+ passes$/);
  const objects = Number((await summary.innerText()).match(/^(\d+) objects/)![1]);
  expect(objects).toBeGreaterThanOrEqual(4);
  await expect(rows).toHaveCount(objects);
  await expect(timeline.getByTestId('timeline-row').filter({ hasText: 'GOES 18' })).toContainText('Never above the mask');
  await expect(timeline.getByTestId('timeline-now')).toBeVisible();

  const blocks = timeline.getByTestId('timeline-pass');
  await expect(blocks.first()).toBeVisible();
  await expect.poll(() => blocks.count()).toBeGreaterThan(objects);

  const block = blocks.first();
  // Scrolling hides the tooltip, so bring the block into view before hovering.
  await block.scrollIntoViewIfNeeded();
  await block.hover();
  const tooltip = page.getByTestId('timeline-tooltip');
  await expect(tooltip).toContainText(/AOS \d\d:\d\d:\d\d/);
  await expect(tooltip).toContainText(/LOS \d\d:\d\d:\d\d/);
  await expect(tooltip).toContainText(/Max \d+\.\d°/);
  await page.screenshot({ path: testInfo.outputPath('pass-timeline-hover.png') });

  await block.click();
  await expect(block).toHaveAttribute('aria-pressed', 'true');
  // Same as clicking a schedule row: the satellite is selected and its pass details open.
  await expect(page.getByTestId('selected-object')).toBeVisible();
  await expect(panel(page, 'Upcoming passes').locator('tr[aria-selected="true"]')).toHaveCount(1);

  await page.mouse.move(0, 0);
  await timeline.scrollIntoViewIfNeeded();
  await timeline.screenshot({ path: testInfo.outputPath('pass-timeline.png') });

  // Narrow screens: labels stay readable and the rows scroll sideways.
  await page.setViewportSize({ width: 420, height: 900 });
  await expect(rows.first()).toContainText('ISS');
  const scroller = timeline.getByTestId('pass-timeline');
  expect(await scroller.evaluate((el) => el.scrollWidth > el.clientWidth)).toBe(true);
  await timeline.scrollIntoViewIfNeeded();
  await timeline.screenshot({ path: testInfo.outputPath('pass-timeline-narrow.png') });
  await page.setViewportSize({ width: 1600, height: 1000 });

  // With "Tracked only" on, the ground-track globe draws every tracked object.
  const groundTrack = panel(page, 'Ground track & footprint');
  await expect(groundTrack.locator('canvas')).toBeVisible();
  await expect(groundTrack).toContainText('Tracked (click to select)');

  // Turning "Tracked only" off removes the timeline and the other objects.
  await panel(page, 'Upcoming passes').getByTestId('tracked-only-toggle').click();
  await expect(panel(page, 'Pass timeline')).toHaveCount(0);
  await expect(groundTrack).not.toContainText('Tracked (click to select)');
  expect(errors).toEqual([]);
});
