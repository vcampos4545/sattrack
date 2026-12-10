import { describe, expect, it } from 'vitest';
import {
  ADDED_LEAF,
  ALL_FILTER_LEAVES,
  CATALOG_GROUPS,
  FILTER_TREE,
  filterLeavesFor,
  pickPrimaryGroup,
  UNLISTED_LEAF,
} from '../../services/celestrak-groups';
import { groupUrl } from '../../services/celestrak';

describe('CelesTrak group table', () => {
  it('has unique ids and one query per group', () => {
    const ids = CATALOG_GROUPS.map((g) => g.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(groupUrl('gpz')).toMatch(/\?SPECIAL=gpz&FORMAT=csv$/);
    expect(groupUrl('iridium-NEXT')).toMatch(/\?GROUP=iridium-NEXT&FORMAT=csv$/);
  });

  it('mirrors CelesTrak\'s sections, with every listed group but "active" as a filter leaf', () => {
    expect(FILTER_TREE.map((s) => s.label)).toEqual([
      'Special-Interest',
      'Weather & Earth Resources',
      'Communications',
      'Navigation',
      'Scientific',
      'Miscellaneous',
      'Other',
    ]);
    const leaves = new Set(ALL_FILTER_LEAVES);
    for (const g of CATALOG_GROUPS) expect(leaves.has(g.id)).toBe(g.id !== 'active');
    expect(FILTER_TREE.find((s) => s.id === 'special')!.leaves.map((l) => l.id)).toContain('cosmos-2251-debris');
    expect(FILTER_TREE.at(-1)!.leaves.map((l) => l.id)).toEqual([UNLISTED_LEAF, ADDED_LEAF]);
  });

  it('picks the most specific group for color and label', () => {
    expect(pickPrimaryGroup(['active', 'last-30-days', 'starlink'])).toBe('starlink');
    expect(pickPrimaryGroup(['gnss', 'gps-ops', 'active'])).toBe('gps-ops');
    // SARSAT is listed before Navigation on CelesTrak's page, but it is a payload on GPS satellites.
    expect(pickPrimaryGroup(['sarsat', 'gnss', 'gps-ops'])).toBe('gps-ops');
    expect(pickPrimaryGroup(['stations', 'amateur', 'visual'])).toBe('stations');
    expect(pickPrimaryGroup(['active', 'gpz'])).toBe('active'); // only cross-cutting groups: page order
    expect(pickPrimaryGroup([])).toBeNull();
  });

  it('gives every object at least one filter leaf', () => {
    expect(filterLeavesFor(['active', 'weather', 'geo'])).toEqual(['weather', 'geo']);
    expect(filterLeavesFor(['active'])).toEqual([UNLISTED_LEAF]);
    expect(filterLeavesFor([])).toEqual([ADDED_LEAF]);
  });
});
