// A session the daemon runs in a team's project folder takes that team over by itself, on its first turn: nobody runs a command.
// The folder is matched exactly (adopt's own path also accepts a parent folder, because the user asked for it there); a team member, a
// helper and a subagent are never taken for a new session; an orchestrator that is running or changed lately keeps the team.
import { type Team } from '../model';
import { baseProvider } from '../team/providers';
import { readTeamMeta } from '../team/meta';
import type { TeamStore } from '../team/store';
import { activate } from './activate';
import { realish } from './dirs';
import { SESSION_ID } from './ids';
import type { AdoptPaseo } from './paseo';
import type { SessionReader } from './session';
import { takeoverTeam, teamForDirectory } from './takeover';

export interface SessionTakeoverAgent {
  id: string;
  provider: string;
  cwd: string;
  parentAgentId: string | null;
  background: boolean;
  metadata: Record<string, unknown>;
}

interface SessionTakeoverDeps {
  store: TeamStore;
  connect: () => Promise<AdoptPaseo>;
  readSession: SessionReader;
  log?: (message: string) => void;
  now?: () => Date;
  /** Runs the activation (default: in this process, once the session is idle). Tests replace it. */
  activation?: (teamId: string, options: { sendRequest: boolean }) => void;
}

/** What the folder says about an agent that just started a turn: the team it belongs to, or nothing (no disk read beyond the team list). */
export function teamOfFolder(store: TeamStore, directory: string): Team | undefined {
  const dir = realish(directory);
  const hits = store.list().filter(team => team.orchestrator && !team.endedAt && realish(team.directory) === dir);
  return hits.length === 1 ? hits[0] : undefined;
}

/** Returns what to call on each turn start. A session already looked at is not looked at again, unless it was refused (its orchestrator may be lost later). */
export function sessionTakeover(deps: SessionTakeoverDeps): (agent: SessionTakeoverAgent) => Promise<'taken-over' | 'refused' | 'skipped'> {
  const { store } = deps;
  const log = deps.log ?? (() => undefined);
  const seen = new Set<string>();
  const activation = deps.activation ?? ((teamId: string, options: { sendRequest: boolean }) => {
    void (async () => {
      const paseo = await deps.connect();
      try {
        await activate({ store, paseo, teamId, sendRequest: options.sendRequest, log: message => log(`takeover ${teamId}: ${message}`) });
      } finally {
        await paseo.close();
      }
    })().catch(error => log(`takeover ${teamId}: activation failed: ${(error as Error).message}`));
  });

  return async agent => {
    if (agent.background || agent.parentAgentId || seen.has(agent.id) || baseProvider(agent.provider) !== 'opencode') return 'skipped';
    if (readTeamMeta(agent.metadata as never)) return 'skipped';
    const team = teamOfFolder(store, agent.cwd);
    if (!team) return 'skipped';
    seen.add(agent.id);

    const paseo = await deps.connect();
    let sessionId: string | undefined;
    try {
      const info = await paseo.get(agent.id);
      sessionId = info?.sessionId ?? info?.runtimeSessionId;
    } finally {
      await paseo.close();
    }
    if (!sessionId || !SESSION_ID.test(sessionId) || team.orchestrator!.sessionId === sessionId) return 'skipped';
    // A session that already leads a team keeps it; a fresh one is matched to the team of its folder.
    if (teamForDirectory(store, agent.cwd, sessionId).own) return 'skipped';

    let outcome;
    try {
      outcome = await takeoverTeam({ store, connect: deps.connect, readSession: deps.readSession, scheduleActivation: activation, ...(deps.now ? { now: deps.now } : {}) }, { teamId: team.id, sessionId });
    } catch (error) {
      seen.delete(agent.id);
      throw error;
    }
    if (outcome.status === 'refused') {
      seen.delete(agent.id);
      log(`takeover of team ${team.id} by session ${sessionId} not made: ${outcome.reason}`);
      return 'refused';
    }
    log(`takeover of team ${team.id} by session ${sessionId}: ${outcome.status}`);
    return outcome.status === 'taken-over' || outcome.status === 'hand-over-resent' ? 'taken-over' : 'skipped';
  };
}
