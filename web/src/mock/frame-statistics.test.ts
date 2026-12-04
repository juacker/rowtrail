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

it('accepts 550 ms for the longest interval and rejects 550.1 ms', () => {
  const sample = (max: number) => frameStatistics([...Array<number>(29).fill((2000 - max) / 29), max]);
  expect(() => assertSmoothPan(sample(550))).not.toThrow();
  expect(() => assertSmoothPan(sample(550.1))).toThrow(/Longest frame interval/);
});

it('requires at least 10 completed frames', () => {
  const atLimit = frameStatistics([...Array<number>(7).fill(125), ...Array<number>(4).fill(281.25)]);
  const belowLimit = frameStatistics([...Array<number>(6).fill(125), ...Array<number>(4).fill(312.5)]);
  expect(() => assertSmoothPan(atLimit)).not.toThrow();
  expect(() => assertSmoothPan(belowLimit)).toThrow(/at least 10 frames/);
});

it('accepts a median of 150 ms and rejects 151 ms', () => {
  const sample = (median: number) => frameStatistics([...Array<number>(10).fill(200 - median), ...Array<number>(10).fill(median)]);
  expect(() => assertSmoothPan(sample(150))).not.toThrow();
  expect(() => assertSmoothPan(sample(151))).toThrow(/Median frame interval/);
});

it('accepts a p95 of 350 ms and rejects 351 ms', () => {
  const sample = (p95: number) => frameStatistics([...Array<number>(18).fill((2000 - p95 - 400) / 18), p95, 400]);
  expect(() => assertSmoothPan(sample(350))).not.toThrow();
  expect(() => assertSmoothPan(sample(351))).toThrow(/p95 frame interval/);
});
