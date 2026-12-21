// A turn that failed because the model provider refused to run it: its budget or quota is used up (OpenRouter: "Workspace monthly
// budget of $10000.00 exceeded"), credits are gone, it is rate limited, or the account or key is refused (OpenRouter: "User not found").
// Restarting the agent cannot help: it fails the same way until the limit or the sign-in is fixed, and every restart is a failed turn.
// Health backs off such an agent and tells the user once per member and kind of fault.
import { redactSecrets } from '../shared/redact';

const oneLine = (message: string): string => redactSecrets(message).replace(/\s+/g, ' ').trim().slice(0, 200);

const LIMIT = /\b(budget|quota|credits?|billing|payment required|insufficient funds|usage limit|spend(?:ing)? limit|rate.?limit(?:ed)?|too many requests)\b|\b(?:402|429)\b/i;

const AUTH = /(?<!:\d{1,6}:)\b(?:401|403)\b(?!:\d)|\buser not found\b|\bunauthori[sz]ed\b|\bunauthenticated\b|\bforbidden\b|\bauthentication (?:failed|failure|error|required)\b|\binvalid[\s_-]*(?:x-)?api[\s_-]*key\b|\bincorrect api key\b|\bapi[\s_-]*key\b[^.\n]{0,40}\b(?:missing|not found|expired|revoked|invalid|disabled)\b|\bno auth(?:entication)? credentials\b|\b(?:access |auth )?token\b[^.\n]{0,30}\b(?:expired|invalid|revoked)\b|\baccount\b[^.\n]{0,30}\b(?:disabled|suspended|deactivated|not found)\b|\bnot (?:logged|signed) in\b/i;

/** What a refused turn needs from the user: money or time (a limit), a sign-in, key or account that the provider does not accept (auth), or a model that is not offered (unavailable). */
export type ProviderFaultKind = 'limit' | 'auth' | 'unavailable';

/**
 * The opencode server holds another definition of a Paseo tool than the one the plugin binds now ("Conflicting Paseo tool definition"),
 * or the bind that failed for it (the "Cannot connect the Paseo tool bridge" wrapper). Only a restart of the server cures it. "Cannot
 * reach OpenCode v2 server" (a server that is down or stalled) is not one: a restart does nothing for a server that is not answering.
 */
export const isBridgeError = (text: string | undefined | null): boolean =>
  !!text && (/Conflicting Paseo tool definition/i.test(text) || (/Cannot connect the Paseo tool bridge/i.test(text) && !/Cannot reach OpenCode v2 server/i.test(text)));

/** The agent's model cannot be used at all ("Model unavailable: anthropic/claude-sonnet-5-5"): a reload of the agent does not change that. */
export const modelUnavailable = (text: string | undefined | null): boolean => !!text && /\bModel unavailable\b/i.test(text);

/** The error text names a provider limit (budget, quota, credits, billing, rate limit); the text with secrets masked, trimmed to one line, else undefined. */
export function providerLimit(message: string | undefined | null): string | undefined {
  if (!message || !LIMIT.test(message)) return undefined;
  return oneLine(message);
}

/** The error text says the provider does not accept the account or key (OpenRouter "User not found", 401, an invalid API key); the text with secrets masked (a 401 often echoes the key), trimmed to one line, else undefined. */
export function providerAuth(message: string | undefined | null): string | undefined {
  if (!message || !AUTH.test(message)) return undefined;
  return oneLine(message);
}

/** The provider fault an error text names, by kind (a limit wins over a sign-in problem when both are named), else undefined. */
export function providerFault(message: string | undefined | null): { kind: ProviderFaultKind; message: string } | undefined {
  const limit = providerLimit(message);
  if (limit) return { kind: 'limit', message: limit };
  const auth = providerAuth(message);
  return auth ? { kind: 'auth', message: auth } : undefined;
}

/** A failed turn's error text as it may be shown or logged: secrets masked, one line, at most 200 characters. */
export const faultText = oneLine;
