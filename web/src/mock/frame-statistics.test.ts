import { expect, it } from 'vitest';
import { assertSmoothPan, frameStatistics } from './frame-statistics';

it.each([[55, 900], [16.7, 1500]])('rejects a single stall among %s ms frames', (cadence, stall) => {
  const count = Math.floor((2000 - stall) / cadence);
  const intervals = Array<number>(count).fill(cadence);
  intervals.splice(5, 0, stall);
  if (2000 - stall > count * cadence) intervals.push(2000 - stall - count * cadence);
  const stats = frameStatistics(intervals);
  expect(stats.p95).toBe(cadence);
  expect(() => assertSmoothPan(stats)).toThrow(/Longest frame interval/);
});

it('accepts a steady pan and uses nearest rank for p95 at an exact percentile boundary', () => {
  const intervals = [...Array<number>(17).fill(100), 70, 120, 110];
  const stats = frameStatistics(intervals);
  expect(stats).toEqual({ count: 19, median: 100, p95: 110, max: 120 });
  expect(() => assertSmoothPan(stats)).not.toThrow();
});
