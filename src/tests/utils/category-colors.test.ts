import { describe, expect, it } from 'vitest';
import { findGroupDefinition, FILTER_TREE, groupCategory } from '../../services/celestrak-groups';
import { CATEGORY_PRIORITY } from '../../types/satellite';
import { CATEGORY_COLORS } from '../../utils/category-colors';

describe('CATEGORY_COLORS', () => {
  it('gives every category its own color', () => {
    const colors = CATEGORY_PRIORITY.map((c) => CATEGORY_COLORS[c].toLowerCase());
    expect(new Set(colors).size).toBe(colors.length);
  });

  it('gives every filter section its own color', () => {
    const colors = FILTER_TREE.map((s) => CATEGORY_COLORS[s.category]);
    expect(new Set(colors).size).toBe(FILTER_TREE.length);
  });

  it('colors Special-Interest groups apart from Other', () => {
    expect(groupCategory(findGroupDefinition('analyst')!)).toBe('special');
    // Objects only in "active" are filtered under Other, so they keep its color.
    expect(groupCategory(findGroupDefinition('active')!)).toBe('other');
  });
});
