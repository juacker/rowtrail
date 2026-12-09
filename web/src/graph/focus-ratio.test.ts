import { expect, it } from 'vitest';
import { cardTier } from './card-tier';
import { cardRatio, compactNeighborhood, focusRatio } from './focus-ratio';

it.each([[0.5, 1], [1.75, 1.75], [6, 3]])('focuses a single node at ratio %s using %s', (current, expected) => {
  expect(focusRatio(current)).toBe(expected);
});

it.each([[40, 3], [113, 2.9], [300, 0.5]])('zooms from spacing %s at ratio %s to a ratio that shows cards', (spacing, current) => {
  const ratio = cardRatio(spacing, current);
  expect(cardTier(spacing * current / ratio, 'dot')).toBe('card');
  expect(cardTier(spacing * current / (ratio * 1.1), 'dot')).not.toBe('card');
});

it.each([[374, 176], [374, 271]])('keeps the selected row and its diagonal group inside a %s × %s free area', (width, height) => {
  const layout = compactNeighborhood([{ x: 2, y: -3 }, { x: 3, y: -2 }], width, height, 252)!;
  expect(layout.width + layout.spacing).toBeLessThanOrEqual(width);
  expect(layout.height + layout.spacing).toBeLessThanOrEqual(height);
  expect(layout.spacing - layout.height).toBeGreaterThanOrEqual(4);
  expect(layout.height).toBeGreaterThanOrEqual(78);
});

it('declines a neighborhood whose controls would overlap even at the narrower card width', () => {
  expect(compactNeighborhood([{ x: 1, y: 1 }, { x: 2, y: 1 }], 300, 180, 252)).toBeNull();
});
