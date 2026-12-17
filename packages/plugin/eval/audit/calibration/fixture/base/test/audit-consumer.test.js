import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createAuditConsumer } from '../src/audit-consumer.js';
import { createQueue } from '../src/queue.js';

test('records an audit event and acks it', () => {
  const queue = createQueue();
  const store = [];
  queue.publish({ action: 'login' });
  createAuditConsumer({ queue, store }).drain();
  assert.deepEqual(store, [{ action: 'login' }]);
  assert.equal(queue.size(), 0);
});

test('requeues a message when the store throws', () => {
  const queue = createQueue();
  const store = { push() { throw new Error('disk full'); } };
  queue.publish({ action: 'login' });
  createAuditConsumer({ queue, store }).drain();
  assert.equal(queue.size(), 1);
});

test('drains every message in order', () => {
  const queue = createQueue();
  const store = [];
  queue.publish({ action: 'a' });
  queue.publish({ action: 'b' });
  createAuditConsumer({ queue, store }).drain();
  assert.deepEqual(store.map(event => event.action), ['a', 'b']);
});
