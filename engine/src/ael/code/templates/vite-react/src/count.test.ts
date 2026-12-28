import { expect, test } from 'vitest';
import { nextCount } from './count';

test('nextCount adds one', () => {
  expect(nextCount(1)).toBe(2);
});
