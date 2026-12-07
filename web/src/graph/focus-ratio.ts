import { cardSpacing } from './card-tier';

export function focusRatio(current: number) {
  return Math.min(3, Math.max(1, current));
}

/**
 * The largest camera ratio that shows full cards, from the marker spacing in pixels at the current
 * ratio. Spacing scales inversely with the ratio; 5% headroom keeps rounding off the chip tier.
 */
export function cardRatio(spacing: number, current: number) {
  return spacing * current / (cardSpacing * 1.05);
}
