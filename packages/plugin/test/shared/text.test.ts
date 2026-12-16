import { describe, expect, test } from 'vitest';
import { sleep, truncate } from '../../server/shared';

describe('truncate', () => {
  test('leaves a short text alone and cuts a long one to max characters with an ellipsis', () => {
    expect(truncate('abc', 3)).toBe('abc');
    expect(truncate('abcd', 3)).toBe('ab…');
    expect(truncate('', 3)).toBe('');
  });
});

describe('sleep', () => {
  test('resolves after the time given', async () => {
    const started = Date.now();
    await sleep(20);
    expect(Date.now() - started).toBeGreaterThanOrEqual(15);
  });
});
