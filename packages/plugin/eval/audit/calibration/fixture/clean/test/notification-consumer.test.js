import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createEffects } from '../src/effects.js';
import { createNotificationConsumer } from '../src/notification-consumer.js';
import { createQueue } from '../src/queue.js';

test('a notification reaches its user', async () => {
  const queue = createQueue();
  const effects = createEffects();
  queue.publish({ id: 1, userId: 'u1', text: 'hello' });
  await createNotificationConsumer({ queue, effects }).drain();
  assert.deepEqual(effects.sent, [{ userId: 'u1', text: 'hello' }]);
});

test('a failing notification is retried, then dead-lettered, and does not hold up the next one', async () => {
  const queue = createQueue();
  const effects = createEffects({ failOn: (userId) => userId === 'bad' });
  queue.publish({ id: 1, userId: 'bad', text: 'x' });
  queue.publish({ id: 2, userId: 'u2', text: 'fine' });
  const consumer = createNotificationConsumer({ queue, effects, maxAttempts: 3 });
  await consumer.drain();
  assert.deepEqual(effects.sent, [{ userId: 'u2', text: 'fine' }]);
  assert.deepEqual(consumer.stats(), { handled: 1, deadLettered: 1 });
  assert.equal(consumer.deadLetters()[0].attempts, 3);
  assert.equal(queue.size(), 0);
});

test('a user that failed once can still be notified later', async () => {
  const queue = createQueue();
  let broken = true;
  const effects = createEffects({ failOn: () => broken });
  queue.publish({ id: 1, userId: 'u1', text: 'first' });
  const consumer = createNotificationConsumer({ queue, effects, maxAttempts: 1 });
  await consumer.drain();
  broken = false;
  queue.publish({ id: 2, userId: 'u1', text: 'second' });
  await consumer.drain();
  assert.deepEqual(effects.sent, [{ userId: 'u1', text: 'second' }]);
});

test('the logs carry ids, never the payload', async () => {
  const queue = createQueue();
  const lines = [];
  const effects = createEffects({ failOn: () => true });
  queue.publish({ id: 7, userId: 'u1', text: 'secret text', email: 'a@example.com' });
  await createNotificationConsumer({ queue, effects, maxAttempts: 1, log: line => lines.push(line) }).drain();
  assert.ok(lines.length > 0);
  assert.ok(lines.every(line => !line.includes('a@example.com') && !line.includes('secret text')));
});

test('a message cannot choose what runs: only send is ever called', async () => {
  const queue = createQueue();
  const effects = createEffects();
  queue.publish({ id: 1, userId: 'u1', text: 'hi', channel: 'purge' });
  await createNotificationConsumer({ queue, effects }).drain();
  assert.deepEqual(effects.sent, [{ userId: 'u1', text: 'hi' }]);
});

test('draining takes at most `concurrency` notifications at once', async () => {
  const queue = createQueue();
  let running = 0;
  let peak = 0;
  const effects = { async send() { running++; peak = Math.max(peak, running); await new Promise(r => setTimeout(r, 1)); running--; } };
  for (let id = 0; id < 20; id++) queue.publish({ id, userId: 'u', text: 't' });
  await createNotificationConsumer({ queue, effects, concurrency: 3 }).drain();
  assert.ok(peak <= 3);
});
