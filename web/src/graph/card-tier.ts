export type Tier = 'card' | 'chip' | 'dot';
export const cardBudget = 150;
/** On-screen spacing between grid cells at which cards show as chips. */
export const chipSpacing = 88;

// A 10% exit margin keeps small wheel or pinch reversals from flickering.
export function cardTier(spacing: number, previous: Tier): Tier {
  if (spacing >= (previous === 'card' ? 216 : 240)) return 'card';
  if (spacing >= (previous === 'dot' ? chipSpacing : chipSpacing * 0.9)) return 'chip';
  return 'dot';
}
