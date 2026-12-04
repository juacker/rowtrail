import { expect, it } from 'vitest';
import { focusRatio } from './focus-ratio';

it.each([[0.5, 1], [1.75, 1.75], [6, 3]])('focuses a single node at ratio %s using %s', (current, expected) => {
  expect(focusRatio(current)).toBe(expected);
});
