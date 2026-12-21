// A click on a member opens its pane (or focuses the open one) in every state; no screen tells the user the member "has no pane".
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';

it('no sidebar source says a member has no pane', () => {
  const src = join(__dirname, '..', 'src');
  const hits = readdirSync(src).filter(file => /has no pane/i.test(readFileSync(join(src, file), 'utf8')));
  expect(hits).toEqual([]);
});
