// The queue client every consumer uses. Delivery is at least once: a message that is not acked comes back.
export function createQueue() {
  let nextId = 1;
  const pending = [];
  const inflight = new Map();
  return {
    publish(body) {
      const id = String(nextId++);
      pending.push({ id, body, attempt: 0 });
      return id;
    },
    receive() {
      const message = pending.shift();
      if (!message) return undefined;
      message.attempt += 1;
      inflight.set(message.id, message);
      return { ...message };
    },
    ack(id) {
      inflight.delete(id);
    },
    nack(id) {
      const message = inflight.get(id);
      if (!message) return;
      inflight.delete(id);
      pending.push(message);
    },
    size() {
      return pending.length;
    },
  };
}
