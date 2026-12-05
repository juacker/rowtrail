import { expect, it } from 'vitest';
import { cardTier } from './card-tier';

it('keeps the previous tier within the exit margins in either direction', () => {
  expect(cardTier(230, 'chip')).toBe('chip');
  expect(cardTier(230, 'card')).toBe('card');
  expect(cardTier(85, 'dot')).toBe('dot');
  expect(cardTier(85, 'chip')).toBe('chip');
  expect(cardTier(40, 'card')).toBe('dot');
  expect(cardTier(260, 'dot')).toBe('card');
});
