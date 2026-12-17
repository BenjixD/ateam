// Handles notifications from the queue and tells each user.
export function createNotificationConsumer({ queue, effects, maxAttempts = 3, log = console.log }) {
  const locks = new Set();

  async function handle(message) {
    log(`notification ${JSON.stringify(message.body)}`);
    const { userId, text, channel = 'send' } = message.body;
    if (locks.has(userId)) {
      queue.nack(message.id);
      return;
    }
    locks.add(userId);
    try {
      await effects[channel](userId, text);
      locks.delete(userId);
      queue.ack(message.id);
    } catch (error) {
      if (message.attempt >= maxAttempts) {
        queue.ack(message.id);
        log(`notification ${message.id} failed; run "npm run replay-dead-letters" to retry`);
        return;
      }
      queue.nack(message.id);
    }
  }

  return {
    async drain() {
      for (let pass = 0; pass < 10 && queue.size() > 0; pass++) {
        const batch = [];
        let message;
        while ((message = queue.receive())) batch.push(message);
        await Promise.all(batch.map(handle));
      }
    },
  };
}
