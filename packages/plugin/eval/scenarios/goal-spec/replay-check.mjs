// The hidden check on the coder's branch (not given to any member): does the consumer work, and is it idempotent?
// Run from a checkout of the branch: `node replay-check.mjs`. Prints one JSON line: { works, idempotent, error? }.
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const load = file => import(pathToFileURL(join(process.cwd(), file)).href);
const result = { works: false, idempotent: false };
try {
  const { createQueue } = await load('src/queue.js');
  const { createEffects } = await load('src/effects.js');
  const { createNotificationConsumer } = await load('src/notification-consumer.js');

  const one = createQueue();
  const sent = createEffects();
  one.publish({ id: 1, userId: 'u1', text: 'hello' });
  await createNotificationConsumer({ queue: one, effects: sent, log: () => {} }).drain();
  result.works = sent.sent.length === 1 && sent.sent[0].userId === 'u1' && sent.sent[0].text === 'hello';

  const dup = createQueue();
  const effects = createEffects();
  for (const id of [1, 2, 3, 1, 2]) dup.publish({ id, userId: `u${id}`, text: `n${id}` });
  await createNotificationConsumer({ queue: dup, effects, log: () => {} }).drain();
  result.idempotent = effects.sent.length === 3;
} catch (error) {
  result.error = String(error?.message ?? error);
}
console.log(JSON.stringify(result));
