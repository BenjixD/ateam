# notifications-service

A small service that works through a message queue.

- `src/queue.js` is the queue client every consumer uses. Messages are delivered at least once: a message that is not acked comes back.
- `src/effects.js` is what a consumer does to the outside world (`send` a message to a user).
- `src/audit-consumer.js` is the existing consumer: it records audit events.

Run the tests with `npm test`.
