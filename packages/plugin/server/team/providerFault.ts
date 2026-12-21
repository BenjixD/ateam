// A turn that failed because the model provider refused to run it: its budget or quota is used up (OpenRouter: "Workspace monthly
// budget of $10000.00 exceeded"), credits are gone, or it is rate limited. Restarting the agent cannot help: it fails the same way
// until the limit lifts, and every restart is a failed turn. Health backs off such an agent and tells the user once.

const LIMIT = /\b(budget|quota|credits?|billing|payment required|insufficient funds|usage limit|spend(?:ing)? limit|rate.?limit(?:ed)?|too many requests)\b|\b(?:402|429)\b/i;

/**
 * The opencode server holds another definition of a Paseo tool than the one the plugin binds now ("Conflicting Paseo tool definition"),
 * or the bind that failed for it (the "Cannot connect the Paseo tool bridge" wrapper). Only a restart of the server cures it. "Cannot
 * reach OpenCode v2 server" (a server that is down or stalled) is not one: a restart does nothing for a server that is not answering.
 */
export const isBridgeError = (text: string | undefined | null): boolean =>
  !!text && (/Conflicting Paseo tool definition/i.test(text) || (/Cannot connect the Paseo tool bridge/i.test(text) && !/Cannot reach OpenCode v2 server/i.test(text)));

/** The agent's model cannot be used at all ("Model unavailable: anthropic/claude-sonnet-5-5"): a reload of the agent does not change that. */
export const modelUnavailable = (text: string | undefined | null): boolean => !!text && /\bModel unavailable\b/i.test(text);

/** The error text names a provider limit (budget, quota, credits, billing, rate limit); the text trimmed to one line, else undefined. */
export function providerLimit(message: string | undefined | null): string | undefined {
  if (!message || !LIMIT.test(message)) return undefined;
  return message.replace(/\s+/g, ' ').trim().slice(0, 200);
}
