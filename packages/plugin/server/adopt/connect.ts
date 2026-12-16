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

/** Runs `connect`; gives up after `timeoutMs` (calling `abandon`) with a DaemonUnreachableError. */
export async function connectWithin(connect: () => Promise<unknown>, abandon: () => Promise<unknown>, url: string, timeoutMs = connectTimeoutMs()): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      connect(),
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`no answer in ${Math.round(timeoutMs / 1000)}s`)), timeoutMs); }),
    ]);
  } catch (error) {
    await Promise.resolve(abandon()).catch(() => {});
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
