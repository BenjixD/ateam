// A turn that failed because the model provider refused to run it: its budget or quota is used up (OpenRouter: "Workspace monthly
// budget of $10000.00 exceeded"), credits are gone, or it is rate limited. Restarting the agent cannot help: it fails the same way
// until the limit lifts, and every restart is a failed turn. Health backs off such an agent and tells the user once.

const LIMIT = /\b(budget|quota|credits?|billing|payment required|insufficient funds|usage limit|spend(?:ing)? limit|rate.?limit(?:ed)?|too many requests)\b|\b(?:402|429)\b/i;

/** The error text names a provider limit (budget, quota, credits, billing, rate limit); the text trimmed to one line, else undefined. */
export function providerLimit(message: string | undefined | null): string | undefined {
  if (!message || !LIMIT.test(message)) return undefined;
  return message.replace(/\s+/g, ' ').trim().slice(0, 200);
}
