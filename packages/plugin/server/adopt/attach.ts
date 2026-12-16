// `team attach`: bring an adopted team's orchestrator back (after a restart of Paseo, opencode or the session), then check it.
// Importing an already-imported session only says "already imported", so attach does the rebind itself: it restores an archived
// record by importing it again (same agent id), and reloads an active one while it is idle. Success means the checks pass.
import type { TeamStore } from '../team/store';
import { teamIdForSession } from './ids';
import { waitIdle } from './activate';
import { explainImportError } from './adopt';
import { ADOPT_PROVIDER, type AdoptPaseo, type AgentInfo } from './paseo';
import type { SessionReader } from './session';
import { adoptLabels, adoptMetadata, type AdoptedTeam, readRequest, teamOf } from './state';
import { verifyOrchestrator, type Check } from './verify';
import { ensureBoundary, writeTeam } from './adopt';

export interface AttachInput {
  /** The session: from $OPENCODE_SESSION_ID or `--session`. */
  sessionId?: string;
  /** A team id, when the session is not the one in team.json (a plain session attaching a team by id). */
  teamId?: string;
}

export interface AttachDeps {
  readSession: SessionReader;
  connect: () => Promise<AdoptPaseo>;
  store: TeamStore;
  scheduleActivation: (teamId: string, options: { sendRequest: boolean }) => void;
  now?: () => Date;
  timing?: { timeoutMs?: number; pollMs?: number; sleep?: (ms: number) => Promise<void> };
}

export interface AttachOutcome {
  teamId: string;
  agentId?: string;
  /** What attach did: `restored` (archived record imported again), `imported` (no record), `reloaded`, `reload-scheduled` or `none`. */
  action: 'restored' | 'imported' | 'reloaded' | 'reload-scheduled' | 'none';
  checks: Check[];
  ok: boolean;
}

export async function attachTeam(deps: AttachDeps, input: AttachInput): Promise<AttachOutcome> {
  const { store } = deps;
  const team = input.teamId ? teamOf(store, input.teamId) : input.sessionId ? teamOf(store, teamIdForSession(input.sessionId)) : undefined;
  if (!team?.orchestrator && input.sessionId && readRequest(store, teamIdForSession(input.sessionId))) throw new Error('the adoption of this session is unfinished (it was started, but team.json has no orchestrator yet): run `agent-teams team adopt` with no arguments to finish it; it picks up what was imported.');
  if (!team?.orchestrator) throw new Error(input.teamId ? `no adopted team ${input.teamId}` : 'this session has no adopted team: run `agent-teams team adopt` first');
  const sessionId = team.orchestrator.sessionId;
  if (input.sessionId && input.sessionId !== sessionId) throw new Error(`team ${team.id} belongs to session ${sessionId}, not ${input.sessionId}: attach from that session`);

  const session = await deps.readSession(sessionId);
  if (session.parentId) throw new Error(`session ${sessionId} is a subagent's: attach from the main session.`);

  const paseo = await deps.connect();
  try {
    const serverId = await paseo.serverId();
    await paseo.ensureProvider();
    let agent = await paseo.findBySession(sessionId);
    let action: AttachOutcome['action'] = 'none';
    let current: AdoptedTeam = team;
    let reopened = true;

    if (agent && !agent.archived && agent.provider !== ADOPT_PROVIDER) throw new Error(`session ${sessionId} is the Paseo agent ${agent.id} on provider ${agent.provider}: not this team's orchestrator, left as it is.`);
    if (agent && !agent.archived && agent.id !== team.orchestrator.agentId) throw new Error(`session ${sessionId} is the Paseo agent ${agent.id}, but team.json names ${team.orchestrator.agentId}: left as it is. Archive the one that should not be the orchestrator.`);

    if (!agent || agent.archived) {
      if (agent && agent.provider !== ADOPT_PROVIDER) throw new Error(`the archived Paseo agent of session ${sessionId} runs on ${agent.provider}: it cannot be restored as ${ADOPT_PROVIDER}.`);
      try {
        agent = await paseo.importSession({ sessionId, cwd: session.directory, labels: adoptLabels(team.id) });
      } catch (error) {
        throw explainImportError(error as Error, sessionId);
      }
      action = team.orchestrator.agentId === agent.id ? 'restored' : 'imported';
      current = writeTeam(deps, { teamId: team.id, request: requestOf(store, team, sessionId), agent, serverId, boundarySeq: await paseo.timelineSeq(agent.id), previous: team });
      await paseo.setMetadata(agent.id, adoptMetadata(team.id));
      if (agent.workspaceId) await paseo.setWorkspaceMetadata(agent.workspaceId, { team: { project: team.id } });
    } else {
      current = await ensureBoundary(store, paseo, team);
      // Already active: reopen it so the bridge is bound again and the open hook runs with the saved identity.
      if (agent.status === 'idle') {
        await paseo.reload(agent.id);
        action = 'reloaded';
        reopened = await waitIdle(paseo, agent.id, deps.timing);
      } else {
        deps.scheduleActivation(team.id, { sendRequest: false });
        action = 'reload-scheduled';
      }
      if (!agent.metadata.team) await paseo.setMetadata(agent.id, adoptMetadata(team.id));
    }

    const fresh: AgentInfo | undefined = await paseo.get(agent.id);
    const checks = verifyOrchestrator({ team: current, agent: fresh, sessionId, sessionDirectory: session.directory, serverId });
    if (!reopened) checks.unshift({ name: 'the reopened session came back idle', ok: false, detail: 'it did not settle after the reload' });
    return { teamId: team.id, agentId: agent.id, action, checks, ok: checks.every(c => c.ok) };
  } finally {
    await paseo.close();
  }
}

function requestOf(store: TeamStore, team: AdoptedTeam, sessionId: string) {
  return readRequest(store, team.id) ?? { sessionId, directory: team.directory, name: team.name, createdAt: team.createdAt };
}
