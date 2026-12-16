// What the user does not have to do: after `team adopt` run 1 told the session to move into the team's folder, this detached helper
// waits for the move (it takes effect when that turn ends), then runs run 2 (import into Paseo) and activates the orchestrator
// (reload once idle, send the request). It is `team proceed <id>`; `team adopt` run by hand does the same steps and stays the fallback.
import { sleep as defaultSleep } from '../shared';
import type { TeamStore } from '../team/store';
import { activate } from './activate';
import { adoptTeam, type AdoptDeps } from './adopt';
import { realish } from './dirs';
import { acquireLock, type Lock } from './lock';
import type { AdoptPaseo } from './paseo';
import { readRequest } from './state';

export const MOVE_TIMEOUT_MS = 10 * 60_000;

export interface ProceedOptions {
  store: TeamStore;
  readSession: AdoptDeps['readSession'];
  connect: () => Promise<AdoptPaseo>;
  teamId: string;
  timeoutMs?: number;
  pollMs?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => Date;
  log?: (message: string) => void;
  /** Passed on to `activate`. */
  activateTiming?: { timeoutMs?: number; pollMs?: number };
  env?: NodeJS.ProcessEnv;
  lock?: (folder: string) => Lock | undefined;
}

export type ProceedResult = 'adopted' | 'already-adopted' | 'busy' | 'no-request' | 'timeout' | 'not-idle' | 'failed';

/**
 * The session is in the team's folder and not in a turn: the folder flips when the adopting turn ends, but `idle` is checked too,
 * since importing and reloading a session that is still in a turn would interrupt it. An export that does not say counts as idle.
 */
async function waitForMove(options: ProceedOptions, sessionId: string, directory: string): Promise<'moved' | 'timeout'> {
  const { pollMs = 3000, timeoutMs = MOVE_TIMEOUT_MS, sleep = defaultSleep } = options;
  const log = options.log ?? (() => {});
  let lastError = '';
  for (let waited = 0; waited <= timeoutMs; waited += pollMs) {
    try {
      const session = await options.readSession(sessionId);
      if (realish(session.directory) === realish(directory) && session.idle !== false) return 'moved';
    } catch (error) {
      const message = (error as Error).message;
      if (message !== lastError) log(`could not read the session: ${message}`);
      lastError = message;
    }
    await sleep(pollMs);
  }
  return 'timeout';
}

export async function proceed(options: ProceedOptions): Promise<ProceedResult> {
  const { store, teamId } = options;
  const log = options.log ?? (() => {});
  const request = readRequest(store, teamId);
  if (!request) {
    log(`team ${teamId} has no request.json: run \`agent-teams team adopt\` in the session first`);
    return 'no-request';
  }
  const lock = (options.lock ?? acquireLock)(store.folder(teamId));
  if (!lock) {
    log('another helper is already continuing this adoption');
    return 'busy';
  }
  try {
    log(`waiting for session ${request.sessionId} to move to ${request.directory}`);
    if ((await waitForMove(options, request.sessionId, request.directory)) === 'timeout') {
      log(`the session did not move to ${request.directory} in time: say "continue" in it, or run \`agent-teams team adopt\` there`);
      return 'timeout';
    }
    let activation = false;
    const outcome = await adoptTeam({
      readSession: options.readSession, connect: options.connect, store, now: options.now,
      scheduleActivation: () => { activation = true; },
    }, { sessionId: request.sessionId, env: options.env });
    if (outcome.status === 'move-needed') {
      log('the session is not in the folder after all: run `agent-teams team adopt` again');
      return 'failed';
    }
    log(`${outcome.status}: agent ${outcome.agentId}${outcome.checks.some(c => !c.ok) ? `; failed checks: ${outcome.checks.filter(c => !c.ok).map(c => c.name).join(', ')}` : ''}`);
    if (!activation) return outcome.status;
    const paseo = await options.connect();
    try {
      const result = await activate({ store, paseo, teamId, sendRequest: true, log, now: options.now, sleep: options.sleep, ...options.activateTiming });
      log(result);
      if (result !== 'activated') return result === 'not-idle' ? 'not-idle' : 'failed';
    } finally {
      await paseo.close();
    }
    return outcome.status;
  } catch (error) {
    log(`failed: ${(error as Error).message}`);
    return 'failed';
  } finally {
    lock.release();
  }
}
