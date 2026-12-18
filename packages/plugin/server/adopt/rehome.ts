// `team rehome <team>`: an existing team gets a new orchestrator session (its own was lost, or the user opened a fresh one). Adopt would
// make a NEW team for the session; this moves the team that is there. The new session is imported (or reused when it already is the
// agent of this folder), team.json names it, and only then the old orchestrator's agent is archived, so a failure part way never leaves
// the team without an orchestrator. A session that is running a turn is never reloaded from here: a helper reopens it once idle.
import { ORCHESTRATOR_LABEL, safeMessage } from '../shared';
import type { TeamStore } from '../team/store';
import { realish } from './dirs';
import { teamIdForSession } from './ids';
import { importSessionHere } from './import';
import { explainImportError, writeTeam } from './adopt';
import { ADOPT_PROVIDER, type AdoptPaseo } from './paseo';
import type { SessionReader } from './session';
import { adoptMetadata, type AdoptedTeam, readRequest, teamOf, writeRequest, LABEL_TEAM } from './state';
import { verifyOrchestrator, type Check } from './verify';

export interface RehomeDeps {
  readSession: SessionReader;
  connect: () => Promise<AdoptPaseo>;
  store: TeamStore;
  /** Starts the detached helper that waits for the new session to be idle and reopens it, so the bridge binds the orchestrator tools. */
  scheduleActivation: (teamId: string, options: { sendRequest: boolean }) => void;
  now?: () => Date;
}

export interface RehomeInput {
  teamId: string;
  /** The session that becomes the orchestrator: the one the command runs in, or `--session`. */
  sessionId: string;
}

export type RehomeOutcome =
  | { status: 'move-needed'; teamId: string; directory: string; sessionId: string }
  | { status: 'rehomed'; teamId: string; sessionId: string; agentId: string; previous: { sessionId: string; agentId: string; archived: boolean }; directory: string; checks: Check[]; warnings: string[] };

const BUSY = new Set(['running', 'initializing']);

export async function rehomeTeam(deps: RehomeDeps, input: RehomeInput): Promise<RehomeOutcome> {
  const { store } = deps;
  const team = teamOf(store, input.teamId);
  if (!team?.orchestrator) throw new Error(`no adopted team ${input.teamId}`);
  if (team.endedAt) throw new Error(`team ${team.id} has ended: it has no orchestrator to replace. Run \`agent-teams team attach ${team.id.slice(0, 8)}\` from its session to bring it back.`);
  const previous = team.orchestrator;
  const sessionId = input.sessionId;
  if (sessionId === previous.sessionId) throw new Error(`session ${sessionId} already is the orchestrator of team ${team.id}: run \`agent-teams team attach ${team.id.slice(0, 8)}\` to reopen it.`);

  const session = await deps.readSession(sessionId);
  if (session.parentId) throw new Error(`session ${sessionId} is a subagent's: run \`team rehome\` in the main session.`);
  // The bridge binds its tools only in the session's own folder (spike C1): the session has to be in the team's folder first.
  if (realish(session.directory) !== realish(team.directory)) return { status: 'move-needed', teamId: team.id, directory: team.directory, sessionId };

  // A team that this session started with `team adopt` (by mistake, or before the old orchestrator was found missing) is folded in when it holds nothing else.
  const stray = teamIdForSession(sessionId) === team.id ? undefined : teamOf(store, teamIdForSession(sessionId));
  if (stray && !stray.endedAt && stray.members.some(m => m.label !== ORCHESTRATOR_LABEL)) {
    throw new Error(`session ${sessionId} is already the orchestrator of team ${stray.id} ("${stray.name}"), which has members of its own: end that team first (\`agent-teams team end ${stray.id.slice(0, 8)}\`), or rehome a different session.`);
  }

  const paseo = await deps.connect();
  try {
    const serverId = await paseo.serverId();
    await paseo.ensureProvider();

    const old = await paseo.get(previous.agentId);
    if (old && !old.archived && BUSY.has(old.status)) throw new Error(`the old orchestrator (agent ${old.id}, session ${previous.sessionId}) is running a turn: it was left as it is. Try again when it is idle, or open it: \`cd ${old.cwd} && opencode -s ${previous.sessionId}\`.`);

    const found = await paseo.findBySession(sessionId);
    if (found && !found.archived) {
      if (found.provider !== ADOPT_PROVIDER) throw new Error(`session ${sessionId} is the Paseo agent ${found.id} on provider ${found.provider}: not importable as an orchestrator, left as it is.`);
      if (realish(found.cwd) !== realish(session.directory)) throw new Error(`session ${sessionId} is the Paseo agent ${found.id} in ${found.cwd}, not in this team's folder ${session.directory}. Unbind it first (\`agent-teams team end\` of the team it was adopted into, from outside this session), then run rehome again.`);
    }

    let agent = found && !found.archived ? found : undefined;
    if (!agent) {
      try {
        agent = await importSessionHere(paseo, { sessionId, cwd: session.directory, labels: { [LABEL_TEAM]: team.id, 'agent-teams.role': ORCHESTRATOR_LABEL } });
      } catch (error) {
        throw explainImportError(error as Error, sessionId, session.directory);
      }
    }

    // Everything that can fail comes before team.json changes: it names the new agent only once that agent is set up.
    const boundarySeq = await paseo.timelineSeq(agent.id);
    await paseo.setMetadata(agent.id, adoptMetadata(team.id));
    if (agent.workspaceId) await paseo.setWorkspaceMetadata(agent.workspaceId, { team: { id: team.id } });
    const request = readRequest(store, team.id) ?? { sessionId, directory: team.directory, name: team.name, createdAt: team.createdAt };
    const adopted: AdoptedTeam = writeTeam(deps, { teamId: team.id, request: { ...request, sessionId, directory: team.directory }, agent, serverId, boundarySeq, previous: team });
    if (readRequest(store, team.id)) writeRequest(store, team.id, { ...request, sessionId, directory: team.directory });

    const warnings: string[] = [];
    let archived = false;
    if (old && !old.archived && old.id !== agent.id) {
      try {
        await paseo.archive(old.id);
        archived = true;
      } catch (error) {
        warnings.push(`the old orchestrator (agent ${old.id}) could not be archived (${safeMessage(error)}); the team already names the new session. Archive it yourself: \`paseo archive ${old.id}\`.`);
      }
    } else archived = true;

    if (stray && !stray.endedAt) {
      store.update(stray.id, current => { current.endedAt = (deps.now?.() ?? new Date()).toISOString(); });
    }
    deps.scheduleActivation(team.id, { sendRequest: false });

    const fresh = await paseo.get(agent.id);
    const checks = verifyOrchestrator({ team: adopted, agent: fresh, sessionId, sessionDirectory: session.directory, serverId });
    return { status: 'rehomed', teamId: team.id, sessionId, agentId: agent.id, previous: { sessionId: previous.sessionId, agentId: previous.agentId, archived }, directory: team.directory, checks, warnings };
  } finally {
    await paseo.close();
  }
}
