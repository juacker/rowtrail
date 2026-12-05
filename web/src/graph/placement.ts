import type { Point } from './store';

// Bitwise operators cover the low word. Handle multiples of 2^32 as well
// if repeated removal and expansion ever carry a lattice coordinate that far.
function lowBit(n: number): number {
  return ((n & -n) >>> 0) || 2 ** 32 * lowBit(n / 2 ** 32);
}

// A sparse 2D Fenwick tree for each quadrant counts occupied cells in rectangles.
// Updates run towards zero, so growing the grid never rebuilds existing counts.
class Quadrant {
  private rows = new Map<number, Map<number, number>>();
  private extent = 0;

  update(x: number, y: number, delta: number) {
    this.extent = Math.max(this.extent, x, y);
    for (let i = x; i > 0; i -= lowBit(i)) {
      let row = this.rows.get(i);
      if (!row) this.rows.set(i, row = new Map<number, number>());
      for (let j = y; j > 0; j -= lowBit(j)) {
        const count = (row.get(j) ?? 0) + delta;
        if (count) row.set(j, count);
        else row.delete(j);
      }
      if (!row.size) this.rows.delete(i);
    }
  }

  private suffix(x: number, y: number) {
    let total = 0;
    for (let i = x; i <= this.extent; i += lowBit(i)) {
      const row = this.rows.get(i);
      if (row) for (let j = y; j <= this.extent; j += lowBit(j)) total += row.get(j) ?? 0;
    }
    return total;
  }

  count(x: number, y: number, right: number, top: number) {
    return this.suffix(x, y) - this.suffix(right + 1, y) - this.suffix(x, top + 1) + this.suffix(right + 1, top + 1);
  }
}

export class Placement {
  private quadrants = Array.from({ length: 4 }, () => new Quadrant());
  private occupied = new Map<string, string>();

  private update({ x, y }: Point, delta: number) {
    // Fold each quadrant to positive one-based Fenwick coordinates.
    this.quadrants[Number(x < 0) + 2 * Number(y < 0)]!.update(x < 0 ? -x : x + 1, y < 0 ? -y : y + 1, delta);

  }

  full(x: number, y: number, right: number, top: number) {
    const area = (right - x + 1) * (top - y + 1);
    if (area === 1) return this.occupied.has(`${x},${y}`);
    let count = 0;
    for (let q = 0; q < 4; q++) {
      const left = Math.max(1, q & 1 ? -right : x + 1);
      const bottom = Math.max(1, q & 2 ? -top : y + 1);
      const endX = q & 1 ? -x : right + 1;
      const endY = q & 2 ? -y : top + 1;
      if (left <= endX && bottom <= endY) count += this.quadrants[q]!.count(left, bottom, endX, endY);
    }
    return count === area;
  }

  at(x: number, y: number) { return this.occupied.get(`${x},${y}`); }

  take(center: Point, id: string): Point {
    const target = this.nearest(center);
    this.occupied.set(`${target.x},${target.y}`, id);
    this.update(target, 1);
    return target;
  }

  private nearest({ x, y }: Point): Point {
    // A square containing more cells than nodes must have a vacancy. Bisect
    // first by square radius, then by column and row for a deterministic tie.
    let low = 0, high = Math.ceil(Math.sqrt(this.occupied.size) / 2);
    while (low < high) {
      const r = Math.floor((low + high) / 2);
      if (this.full(x - r, y - r, x + r, y + r)) low = r + 1;
      else high = r;
    }
    const radius = low;
    let left = x - radius, right = x + radius;
    const bottom = y - radius, top = y + radius;
    while (left < right) {
      const mid = Math.floor((left + right) / 2);
      if (this.full(left, bottom, mid, top)) left = mid + 1;
      else right = mid;
    }
    low = bottom; high = top;
    while (low < high) {
      const mid = Math.floor((low + high) / 2);
      if (this.full(left, low, left, mid)) low = mid + 1;
      else high = mid;
    }
    return { x: left, y: low };
  }

  release(target: Point) {
    this.occupied.delete(`${target.x},${target.y}`);
    this.update(target, -1);
  }
}
