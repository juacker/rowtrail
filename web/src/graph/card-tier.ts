export type Tier = 'card' | 'chip' | 'dot';
export const cardBudget = 150;

// A 10% exit margin keeps small wheel or pinch reversals from flickering.
export function cardTier(spacing: number, previous: Tier): Tier {
  if (spacing >= (previous === 'card' ? 216 : 240)) return 'card';
  if (spacing >= (previous === 'dot' ? 88 : 79.2)) return 'chip';
  return 'dot';
}
