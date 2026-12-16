// Connecting the CLI to the Paseo daemon, once, with a limit. The client's own connect() retries forever when the daemon is down,
// so every command that reached for it (end, attach, adopt, unbind, start --spawn) hung; here it fails with a plain message instead.
import { DaemonClient } from '@getpaseo/client/internal/daemon-client';
import { randomUUID } from 'node:crypto';
import { redactSecrets, safeMessage } from '../shared/redact';

export const DEFAULT_CONNECT_TIMEOUT_MS = 8000;

export function connectTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
  const value = Number(env.AGENT_TEAMS_CONNECT_TIMEOUT_MS);
  return Number.isFinite(value) && value > 0 ? value : DEFAULT_CONNECT_TIMEOUT_MS;
}

export class DaemonUnreachableError extends Error {
  constructor(url: string, reason: string) {
    super(`cannot reach Paseo at ${redactSecrets(url)}: is the daemon running? (${safeMessage(new Error(reason))}). Start it with \`paseo daemon start\` and run the command again.`);
    this.name = 'DaemonUnreachableError';
  }
}

/** What each kind of call may take, as multiples of the base limit (20s, or `AGENT_TEAMS_CALL_TIMEOUT_MS`). None is unbounded. */
export const CALL_LIMITS = { call: 1, import: 6, start: 9, end: 15 } as const;
export const DEFAULT_CALL_TIMEOUT_MS = 20_000;

export function callTimeoutMs(kind: keyof typeof CALL_LIMITS = 'call', env: NodeJS.ProcessEnv = process.env): number {
  const value = Number(env.AGENT_TEAMS_CALL_TIMEOUT_MS);
  return (Number.isFinite(value) && value > 0 ? value : DEFAULT_CALL_TIMEOUT_MS) * CALL_LIMITS[kind];
}

export class DaemonTimeoutError extends Error {
  constructor(url: string, what: string, ms: number) {
    super(`Paseo at ${redactSecrets(url)} did not answer ${what} within ${Math.max(1, Math.round(ms / 1000))}s: is the daemon stuck? Check \`paseo daemon status\`, restart it if needed and run the command again.`);
    this.name = 'DaemonTimeoutError';
  }
}

/** Never throws, never waits more than `ms`: for cleanup (closing a client that may be stalled). */
export async function closeQuietly(close: () => Promise<unknown>, ms = 2000): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([
    Promise.resolve().then(close).catch(() => {}),
    new Promise<void>(resolve => { timer = setTimeout(resolve, ms); }),
  ]);
  if (timer) clearTimeout(timer);
}

/** `work`'s result, or a DaemonTimeoutError after `ms`: the call is left behind (the CLI exits), never waited for. */
export async function withDeadline<T>(work: Promise<T> | (() => Promise<T>), ms: number, what: string, url: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const pending = typeof work === 'function' ? Promise.resolve().then(work) : work;
  pending.catch(() => {});
  try {
    return await Promise.race([
      pending,
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new DaemonTimeoutError(url, what, ms)), ms); }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** Runs `connect`; gives up after `timeoutMs` with a DaemonUnreachableError. `abandon` runs in the background: a stalled close cannot delay the error. */
export async function connectWithin(connect: () => Promise<unknown>, abandon: () => Promise<unknown>, url: string, timeoutMs = connectTimeoutMs()): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      connect(),
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`no answer in ${Math.round(timeoutMs / 1000)}s`)), timeoutMs); }),
    ]);
  } catch (error) {
    void closeQuietly(abandon);
    throw new DaemonUnreachableError(url, (error as Error).message);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** A connected DaemonClient for a one-shot command: it does not reconnect, and a daemon that is down is an error. */
export async function connectDaemonClient(url: string, password = process.env.PASEO_PASSWORD, timeoutMs = connectTimeoutMs()): Promise<DaemonClient> {
  const client = new DaemonClient({
    url,
    clientId: `agent-teams-${randomUUID()}`,
    clientType: 'cli',
    reconnect: { enabled: false },
    connectTimeoutMs: timeoutMs,
    ...(password ? { password } : {}),
  } as ConstructorParameters<typeof DaemonClient>[0]);
  await connectWithin(() => client.connect(), () => client.close(), url, timeoutMs);
  return client;
}
