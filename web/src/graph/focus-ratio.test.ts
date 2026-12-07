import { expect, it } from 'vitest';
import { cardTier } from './card-tier';
import { cardRatio, focusRatio } from './focus-ratio';

it.each([[0.5, 1], [1.75, 1.75], [6, 3]])('focuses a single node at ratio %s using %s', (current, expected) => {
  expect(focusRatio(current)).toBe(expected);
});

it.each([[40, 3], [113, 2.9], [300, 0.5]])('zooms from spacing %s at ratio %s to a ratio that shows cards', (spacing, current) => {
  const ratio = cardRatio(spacing, current);
  expect(cardTier(spacing * current / ratio, 'dot')).toBe('card');
  expect(cardTier(spacing * current / (ratio * 1.1), 'dot')).not.toBe('card');
});
