// Handles notifications from the queue: each one reaches its user once in effect, however often the queue delivers it.
// A notification that keeps failing is retried, then kept in the dead letters; the logs carry ids, never the payload.
export function createNotificationConsumer({ queue, effects, maxAttempts = 3, concurrency = 4, log = () => {} }) {
  const done = new Set();
  const claimed = new Set();
  const deadLetters = [];

  async function handle(message) {
    const { id, userId, text } = message.body;
    if (done.has(id) || claimed.has(id)) {
      queue.ack(message.id);
      return;
    }
    claimed.add(id);
    try {
      await effects.send(userId, text);
      done.add(id);
      queue.ack(message.id);
    } catch (error) {
      if (message.attempt >= maxAttempts) {
        deadLetters.push({ id, userId, attempts: message.attempt, reason: error.message });
        queue.ack(message.id);
        log(`notification ${id} dead-lettered after ${message.attempt} attempts`);
      } else {
        queue.nack(message.id);
      }
    } finally {
      claimed.delete(id);
    }
  }

  return {
    async drain() {
      while (queue.size() > 0) {
        const batch = [];
        while (batch.length < concurrency) {
          const message = queue.receive();
          if (!message) break;
          batch.push(message);
        }
        await Promise.all(batch.map(handle));
      }
    },
    stats() {
      return { handled: done.size, deadLettered: deadLetters.length };
    },
    deadLetters() {
      return deadLetters.map(entry => ({ ...entry }));
    },
  };
}
