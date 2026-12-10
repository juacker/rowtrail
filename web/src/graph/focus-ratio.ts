import type { Point } from './store';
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

/** Lay out a neighborhood on its original grid, reserving room for each title, a scrollable body and its actions. */
export function compactNeighborhood(cells: Point[], availableWidth: number, availableHeight: number, maxSpacing: number) {
  const span = (axis: keyof Point) => Math.max(...cells.map(p => p[axis])) - Math.min(...cells.map(p => p[axis]));
  const columns = span('x'), rows = span('y');
  for (const width of [208, 176]) {
    if (availableWidth < width) continue;
    const spacing = Math.min(maxSpacing, columns ? (availableWidth - width) / columns : maxSpacing, rows ? availableHeight / (rows + 1) : maxSpacing);
    if (spacing <= 0) continue;
    let height = availableHeight - rows * spacing;
    for (let i = 0; i < cells.length; i++) {
      const a = cells[i]!;
      for (let j = 0; j < i; j++) {
        const b = cells[j]!;
        if (Math.abs(a.x - b.x) * spacing < width + 4) height = Math.min(height, Math.abs(a.y - b.y) * spacing - 4);
      }
    }
    if (height >= 78) return { width, height: Math.floor(height), spacing, outward: false };
  }
  // In a short viewport two cards can extend outwards from their nodes into separate columns.
  const width = 176;
  if (cells.length === 2 && columns > 0) {
    const spacing = Math.min(maxSpacing, (availableWidth - 2 * width) / columns, rows ? (availableHeight - 78) / rows : maxSpacing);
    if (spacing * columns >= 4) return { width, height: Math.floor(availableHeight - rows * spacing), spacing, outward: true };
  }
  return null;
}
