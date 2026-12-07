export type Tier = 'card' | 'chip' | 'dot';
export const cardBudget = 150;
/** On-screen spacing between grid cells at which cards show as chips, and as full cards. */
export const chipSpacing = 88;
export const cardSpacing = 240;

// A 10% exit margin keeps small wheel or pinch reversals from flickering.
export function cardTier(spacing: number, previous: Tier): Tier {
  if (spacing >= (previous === 'card' ? cardSpacing * 0.9 : cardSpacing)) return 'card';
  if (spacing >= (previous === 'dot' ? chipSpacing : chipSpacing * 0.9)) return 'chip';
  return 'dot';
}
