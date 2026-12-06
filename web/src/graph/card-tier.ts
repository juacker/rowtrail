export type Tier = 'card' | 'chip' | 'dot';
export const cardBudget = 150;
/** Marker spacing in pixels at which cards appear. */
export const cardSpacing = 240;

// A 10% exit margin keeps small wheel or pinch reversals from flickering.
export function cardTier(spacing: number, previous: Tier): Tier {
  if (spacing >= (previous === 'card' ? cardSpacing * 0.9 : cardSpacing)) return 'card';
  if (spacing >= (previous === 'dot' ? 88 : 79.2)) return 'chip';
  return 'dot';
}
