// The existing consumer: records audit events. A message that cannot be stored goes back to the queue.
export function createAuditConsumer({ queue, store }) {
  return {
    drain() {
      let message;
      while ((message = queue.receive())) {
        try {
          store.push(message.body);
          queue.ack(message.id);
        } catch {
          queue.nack(message.id);
          return;
        }
      }
    },
  };
}
