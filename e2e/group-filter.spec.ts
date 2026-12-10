import { expect, test } from '@playwright/test';
import { useCachedCelestrak } from './celestrak-cache';
import { collectErrors } from './helpers';

const shown = async (button: import('@playwright/test').Locator) => {
  const m = /([\d,]+) \/ ([\d,]+) shown/.exec(await button.innerText());
  return { shown: Number(m![1]!.replace(/,/g, '')), total: Number(m![2]!.replace(/,/g, '')) };
};

test('the group filter tree hides and shows CelesTrak groups, and search follows it', async ({ page }) => {
  const errors = collectErrors(page);
  await useCachedCelestrak(page);
  await page.goto('/');
  await expect(page.getByTestId('catalog-status')).toContainText(/[1-9][\d,]* objects/);

  const toggle = page.getByRole('button', { name: /^Groups/ });
  await toggle.click();
  const tree = page.getByRole('group', { name: 'Group filters' });
  for (const section of ['Special-Interest', 'Weather & Earth Resources', 'Communications', 'Navigation', 'Scientific', 'Miscellaneous', 'Other']) {
    await expect(tree.getByRole('checkbox', { name: `Show ${section}` })).toBeVisible();
  }
  const all = await shown(toggle);
  expect(all.shown).toBe(all.total);
  expect(all.total).toBeGreaterThan(10_000);

  await tree.getByRole('button', { name: 'Hide all' }).click();
  await expect.poll(async () => (await shown(toggle)).shown).toBe(0);
  await expect(page.getByText(/0 objects · SGP4/)).toBeVisible();

  // One group, then its whole section (tri-state parent).
  await tree.getByRole('button', { name: 'Expand Special-Interest' }).click();
  await tree.getByRole('checkbox', { name: 'Space Stations' }).check();
  // Group lists download one at a time after the element sets; wait for this one.
  await expect.poll(async () => (await shown(toggle)).shown, { timeout: 60_000 }).toBeGreaterThan(0);
  const stations = (await shown(toggle)).shown;
  expect(stations).toBeLessThan(100);
  const parent = tree.getByRole('checkbox', { name: 'Show Special-Interest' });
  await expect(parent).toHaveAttribute('aria-checked', 'mixed');
  await parent.click();
  await expect(parent).toBeChecked();
  await expect.poll(async () => (await shown(toggle)).shown).toBeGreaterThan(stations);

  // Wait for every group list (they arrive one at a time) so Starlink objects know their group.
  await expect(tree.getByText(/Downloading group lists/)).toHaveCount(0, { timeout: 120_000 });
  // Search covers what is shown; hidden matches are counted and can be listed.
  await page.keyboard.press('Escape');
  await page.getByLabel('Search satellites').fill('starlink');
  await expect(page.getByText(/more in hidden groups/)).toBeVisible();
  await page.getByText(/more in hidden groups/).click();
  await expect(page.getByRole('option', { name: /STARLINK/ }).first()).toBeVisible();
  // Picking a hidden object shows its group again.
  await page.getByRole('option', { name: /STARLINK/ }).first().click();
  await toggle.click();
  await tree.getByRole('button', { name: 'Expand Communications' }).click();
  await expect(tree.getByRole('checkbox', { name: 'Starlink' })).toBeChecked();

  await tree.getByRole('button', { name: 'Show all' }).click();
  await expect.poll(async () => (await shown(toggle)).shown).toBe((await shown(toggle)).total);
  expect(errors).toEqual([]);
});
