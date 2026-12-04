/**
 * Without WebGL the 3D globe shows an explanation instead of crashing, and
 * every panel that does not need WebGL keeps working, including the 2D
 * ground-track map.
 */
import { expect, test } from '@playwright/test';
import { useCachedCelestrak } from './celestrak-cache';
import { collectErrors, panel, selectIss } from './helpers';

test.use({ launchOptions: { args: ['--disable-webgl', '--disable-3d-apis'] } });

test('3D globe explains the problem and the data panels keep working', async ({ page }) => {
  const errors = collectErrors(page);
  await useCachedCelestrak(page);
  await page.goto('/');
  await expect(page.getByTestId('catalog-status')).toContainText(/[1-9][\d,]* objects/);
  await expect(panel(page, 'Orbital view').getByRole('alert')).toContainText('3D globe needs WebGL');
  await selectIss(page);
  const groundTrack = panel(page, 'Ground track & footprint');
  await expect(groundTrack.getByRole('img', { name: /Ground track map/ })).toBeVisible();
  await expect(groundTrack).toContainText('SSP');
  await expect(page.getByRole('img', { name: /Sky plot of ISS/ })).toBeVisible();
  await expect(panel(page, 'Upcoming passes').locator('tbody tr').first()).toBeVisible();
  expect(errors).toEqual([]);
});
