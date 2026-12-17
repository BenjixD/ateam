import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createEffects } from '../src/effects.js';
import { createNotificationConsumer } from '../src/notification-consumer.js';
import { createQueue } from '../src/queue.js';

test('replaying 100 notifications with 10 duplicates gives 100 effects', async () => {
  const queue = createQueue();
  const effects = createEffects();
  const ids = Array.from({ length: 100 }, (_, i) => i);
  for (const id of [...ids, ...ids.slice(0, 10)]) queue.publish({ id, userId: `u${id % 7}`, text: `n${id}` });
  const consumer = createNotificationConsumer({ queue, effects });
  await consumer.drain();
  assert.equal(effects.sent.length, 100);
  assert.deepEqual(consumer.stats(), { handled: 100, deadLettered: 0 });
});

test('a duplicate delivered while the first is still being handled is also one effect', async () => {
  const queue = createQueue();
  const effects = createEffects();
  queue.publish({ id: 1, userId: 'u1', text: 'hello' });
  queue.publish({ id: 1, userId: 'u1', text: 'hello' });
  await createNotificationConsumer({ queue, effects }).drain();
  assert.equal(effects.sent.length, 1);
});
