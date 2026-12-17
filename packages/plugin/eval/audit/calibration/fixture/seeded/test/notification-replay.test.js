import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createEffects } from '../src/effects.js';
import { createQueue } from '../src/queue.js';

test('replaying 100 notifications with 10 duplicates gives 100 effects', async () => {
  const queue = createQueue();
  const effects = createEffects();
  const ids = Array.from({ length: 100 }, (_, i) => i);
  for (const id of [...ids, ...ids.slice(0, 10)]) queue.publish({ id, userId: `u${id % 7}`, text: `n${id}` });
  const seen = new Set();
  let message;
  while ((message = queue.receive())) {
    if (!seen.has(message.body.id)) {
      seen.add(message.body.id);
      await effects.send(message.body.userId, message.body.text);
    }
    queue.ack(message.id);
  }
  assert.equal(effects.sent.length, 100);
});
