// The window boundaries add one interval beyond the number of completed renders.
export function frameStatistics(intervals: readonly number[]) {
  const sorted = intervals.toSorted((a, b) => a - b);
  if (!sorted.length) throw new Error('Expected at least the window boundary interval');
  // Nearest rank for p95: the first value covering at least 95% of the sample.
  return {
    count: sorted.length - 1,
    median: sorted[Math.floor(sorted.length / 2)]!,
    p95: sorted[Math.ceil(sorted.length * 0.95) - 1]!,
    max: sorted[sorted.length - 1]!,
  };
}

export function assertSmoothPan(stats: ReturnType<typeof frameStatistics>) {
  if (stats.count < 10) throw new Error('Expected at least 10 frames in the two-second pan');
  if (stats.median > 150) throw new Error('Median frame interval exceeded 150 ms');
  if (stats.p95 > 350) throw new Error('p95 frame interval exceeded 350 ms');
  // Eight normal SwiftShader pans peaked at 462 ms. Allow ~20% headroom for scheduling jitter.
  if (stats.max > 550) throw new Error(`Longest frame interval ${stats.max.toFixed(1)} ms exceeded 550 ms`);
}
