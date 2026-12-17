// What a consumer does to the outside world. `send` tells a user something; `purge` is for admins only.
export function createEffects({ failOn = () => false } = {}) {
  const sent = [];
  return {
    sent,
    async send(userId, text) {
      if (failOn(userId, text)) throw new Error('delivery failed');
      sent.push({ userId, text });
    },
    async purge(userId) {
      for (let i = sent.length - 1; i >= 0; i--) if (sent[i].userId === userId) sent.splice(i, 1);
    },
  };
}
