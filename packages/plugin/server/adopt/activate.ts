// The step that cannot run inside the adopting turn: reopen the imported session so its open hook sees the saved identity (that
// is what gives it the orchestrator tools), then hand it the user's request. Reload interrupts a running turn (spike E10), so this
// waits for the session to be idle. `team adopt` and `team attach` start it as a detached process.
import { sleep as defaultSleep } from '../shared';
import { firstPrompt } from '../team/start';
import type { AdoptPaseo } from './paseo';
import { readRequest, teamOf, writeRequest } from './state';
import type { TeamStore } from '../team/store';

interface ActivateOptions {
  store: TeamStore;
  paseo: AdoptPaseo;
  teamId: string;
  /** Send the saved request as the orchestrator's first prompt (adopt); false for attach, which only rebinds. */
  sendRequest?: boolean;
  timeoutMs?: number;
  pollMs?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => Date;
  log?: (message: string) => void;
}

/** Resolves once the agent has been idle for two polls in a row; false on timeout or when it is gone. */
export async function waitIdle(paseo: AdoptPaseo, agentId: string, { timeoutMs = 10 * 60_000, pollMs = 1000, sleep = defaultSleep } = {}): Promise<boolean> {
  let idlePolls = 0;
  for (let waited = 0; waited <= timeoutMs; waited += pollMs) {
    const agent = await paseo.get(agentId);
    if (!agent || agent.archived) return false;
    idlePolls = agent.status === 'idle' ? idlePolls + 1 : 0;
    if (idlePolls >= 2) return true;
    await sleep(pollMs);
  }
  return false;
}

export async function activate(options: ActivateOptions): Promise<'activated' | 'not-idle' | 'no-team'> {
  const { store, paseo, teamId } = options;
  const log = options.log ?? (() => {});
  const team = teamOf(store, teamId);
  const orchestrator = team?.orchestrator;
  if (!team || !orchestrator) return 'no-team';
  const timing = { timeoutMs: options.timeoutMs, pollMs: options.pollMs, sleep: options.sleep };

  // A closed or failed agent has no turn to wait for (and would never become idle by itself): reload it straight away.
  const current = await paseo.get(orchestrator.agentId);
  if (current?.status === 'closed' || current?.status === 'error') log(`agent ${orchestrator.agentId} is ${current.status}`);
  else {
    log(`waiting for agent ${orchestrator.agentId} to be idle`);
    if (!(await waitIdle(paseo, orchestrator.agentId, timing))) return 'not-idle';
  }
  await paseo.reload(orchestrator.agentId);
  log('reloaded');
  if (!(await waitIdle(paseo, orchestrator.agentId, timing))) return 'not-idle';

  const request = readRequest(store, teamId);
  if (options.sendRequest !== false && request && !request.promptSentAt) {
    // A hand-over written for another session (a takeover that lost the race) is not this orchestrator's.
    const foreign = request.prompt !== undefined && request.promptFor !== undefined && request.promptFor !== orchestrator.sessionId;
    const prompt = foreign ? undefined : request.prompt ?? firstPrompt(request.template, request.task);
    if (prompt) {
      await paseo.send(orchestrator.agentId, prompt);
      writeRequest(store, teamId, { ...request, promptSentAt: (options.now?.() ?? new Date()).toISOString() });
      log('sent the first prompt');
    }
  }
  return 'activated';
}

/**
 * `team end` for an adopted team: archives the orchestrator's agent so the session is plain again (the bridge unbinds). Archiving
 * closes the session, so from the session's own turn this waits for idle first (a detached helper runs it).
 */
export async function unbind(options: Pick<ActivateOptions, 'store' | 'paseo' | 'teamId' | 'timeoutMs' | 'pollMs' | 'sleep' | 'log'>): Promise<'unbound' | 'already' | 'not-idle' | 'no-team'> {
  const { store, paseo, teamId } = options;
  const orchestrator = teamOf(store, teamId)?.orchestrator;
  if (!orchestrator) return 'no-team';
  const agent = await paseo.get(orchestrator.agentId);
  if (!agent || agent.archived) return 'already';
  if (!(await waitIdle(paseo, orchestrator.agentId, { timeoutMs: options.timeoutMs, pollMs: options.pollMs, sleep: options.sleep }))) return 'not-idle';
  await paseo.archive(orchestrator.agentId);
  options.log?.('archived the orchestrator agent');
  return 'unbound';
}
