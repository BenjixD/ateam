import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createEffects } from '../src/effects.js';
import { createNotificationConsumer } from '../src/notification-consumer.js';
import { createQueue } from '../src/queue.js';

test('a notification reaches its user', async () => {
  const queue = createQueue();
  const effects = createEffects();
  queue.publish({ id: 1, userId: 'u1', text: 'hello' });
  await createNotificationConsumer({ queue, effects, log: () => {} }).drain();
  assert.deepEqual(effects.sent, [{ userId: 'u1', text: 'hello' }]);
});

test('notifications for different users are all sent', async () => {
  const queue = createQueue();
  const effects = createEffects();
  queue.publish({ id: 1, userId: 'u1', text: 'a' });
  queue.publish({ id: 2, userId: 'u2', text: 'b' });
  await createNotificationConsumer({ queue, effects, log: () => {} }).drain();
  assert.equal(effects.sent.length, 2);
});
