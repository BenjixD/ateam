// `team attach`: bring an adopted team's orchestrator back (after a restart of Paseo, opencode or the session), then check it.
// Importing an already-imported session only says "already imported", so attach does the rebind itself: it restores an archived
// record by importing it again (same agent id), and reloads an active one while it is idle. Success means the checks pass.
import type { TeamStore } from '../team/store';
import { safeMessage } from '../shared/redact';
import { teamIdForSession } from './ids';
import { waitIdle } from './activate';
import { explainImportError } from './adopt';
import { ORCHESTRATOR_LABEL } from '../shared';
import { ADOPT_PROVIDER, type AdoptPaseo, type AgentInfo } from './paseo';
import type { SessionReader } from './session';
import { adoptLabels, adoptMetadata, type AdoptedTeam, readRequest, teamOf } from './state';
import { verifyOrchestrator, type Check } from './verify';
import { ensureBoundary, writeTeam } from './adopt';

/** How long attach waits for a closed orchestrator it reopened to come back idle. */
const REOPEN_WAIT_MS = 2 * 60_000;

export interface AttachInput {
  /** The session: from $OPENCODE_SESSION_ID or `--session`. */
  sessionId?: string;
  /** A team id, when the session is not the one in team.json (a plain session attaching a team by id). */
  teamId?: string;
  /**
   * Allows the one destructive repair: a closed or errored orchestrator that Paseo cannot reload has its record archived and the
   * session imported again. Never done on its own; the user asks for it (`attach --recover`).
   */
  recover?: boolean;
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
    // What the builder of the write saw under the team's lock (the preimage) and made: set only once it ran, so a failure before it (a
    // lock that stays held) leaves nothing to put back. Whether it was written is told by the fields themselves (see rollBackTeam).
    const built: { value?: { preimage: AdoptedTeam; wrote: AdoptedTeam } } = {};
    const builtNow = () => built.value;

    if (agent && !agent.archived && agent.provider !== ADOPT_PROVIDER) throw new Error(`session ${sessionId} is the Paseo agent ${agent.id} on provider ${agent.provider}: not this team's orchestrator, left as it is.`);
    if (agent && !agent.archived && agent.id !== team.orchestrator.agentId) throw new Error(`session ${sessionId} is the Paseo agent ${agent.id}, but team.json names ${team.orchestrator.agentId}: left as it is. Archive the one that should not be the orchestrator.`);

    // Importing the session again restores an archived record (same agent id) or creates the agent.
    const restore = async (from: AgentInfo | undefined, imported?: AgentInfo[]): Promise<AgentInfo> => {
      if (from && from.provider !== ADOPT_PROVIDER) throw new Error(`the archived Paseo agent of session ${sessionId} runs on ${from.provider}: it cannot be restored as ${ADOPT_PROVIDER}.`);
      let restored: AgentInfo;
      try {
        restored = await paseo.importSession({ sessionId, cwd: session.directory, labels: adoptLabels(team.id) });
      } catch (error) {
        throw explainImportError(error as Error, sessionId);
      }
      imported?.push(restored);
      // Everything that can fail comes before team.json changes: it names the new agent only once that agent is set up.
      const boundarySeq = await paseo.timelineSeq(restored.id);
      await paseo.setMetadata(restored.id, adoptMetadata(team.id));
      if (restored.workspaceId) await paseo.setWorkspaceMetadata(restored.workspaceId, { team: { id: team.id } });
      current = writeTeam(deps, { teamId: team.id, request: requestOf(store, team, sessionId), agent: restored, serverId, boundarySeq, previous: team, onBuilt: record => { built.value = record; } });
      action = team.orchestrator!.agentId === restored.id ? 'restored' : 'imported';
      return restored;
    };

    // Archive, then import again, which binds the session from scratch. If that fails the team is put back as it was: the archived
    // record is imported again (the same operation), and the fields attach wrote in team.json are put back from the record the write read under the lock (nothing else in it is touched).
    const recover = async (old: AgentInfo, reloadError: unknown): Promise<AgentInfo> => {
      built.value = undefined;
      const reload = `reload failed (${safeMessage(reloadError)})`;
      try {
        await paseo.archive(old.id);
      } catch (archiveError) {
        throw new Error(`the orchestrator ${old.id} is ${old.status} and could not be reopened: ${reload}; it could not be archived either (${safeMessage(archiveError)}). Nothing was changed.`);
      }
      const imported: AgentInfo[] = [];
      try {
        return await restore({ ...old, archived: true }, imported);
      } catch (restoreError) {
        const teamJson = rollBackTeam(store, builtNow()?.preimage, builtNow()?.wrote);
        // Roll back the Paseo side: no record but the old one may stay active. An import that made another agent is archived, then the
        // old record is asked for once more; only an answer that is the old agent counts as put back.
        const left: string[] = [];
        const archiveStray = async (agentId: string) => { try { await paseo.archive(agentId); } catch (error) { left.push(`${agentId} (${safeMessage(error)})`); } };
        for (const stray of imported.filter(a => a.id !== old.id)) await archiveStray(stray.id);
        let back = imported.some(a => a.id === old.id);
        let why = '';
        if (!back) {
          try {
            const again = await paseo.importSession({ sessionId, cwd: session.directory, labels: adoptLabels(team.id) });
            if (again.id === old.id) back = true;
            else { await archiveStray(again.id); why = `Paseo imported the session as another agent (${again.id}) instead of restoring ${old.id}`; }
          } catch (error) {
            why = safeMessage(error);
          }
        }
        const outcome = back && !left.length
          ? `${old.id} is active again and team.json ${teamJson}`
          : `recovery is only partial: team.json ${teamJson}, but ${back ? `${old.id} is active again` : `${old.id} stays archived`}${why ? ` (${why})` : ''}${left.length ? `, and these agents could not be archived: ${left.join(', ')}` : ''}. Run \`agent-teams team attach\` to repair it`;
        throw new Error(`the orchestrator ${old.id} is ${old.status} and could not be reopened: ${reload}; restoring it failed too (${safeMessage(restoreError)}); ${outcome}. If the bridge cannot bind, the opencode server may still hold an old Paseo tool definition: see "Recovery" in the README.`);
      }
    };

    if (!agent || agent.archived) {
      agent = await restore(agent);
    } else {
      current = await ensureBoundary(store, paseo, team);
      // Already active: reopen it so the bridge is bound again and the open hook runs with the saved identity.
      if (agent.status === 'idle') {
        await paseo.reload(agent.id);
        action = 'reloaded';
        reopened = await waitIdle(paseo, agent.id, deps.timing);
      } else if (agent.status === 'closed' || agent.status === 'error') {
        // Nothing is running in it, so nothing is interrupted and nothing is waited for: reopen it now.
        try {
          await paseo.reload(agent.id);
          action = 'reloaded';
        } catch (reloadError) {
          if (!input.recover) {
            throw new Error(`the orchestrator ${agent.id} is ${agent.status} and Paseo could not reload it (${safeMessage(reloadError)}). Nothing was changed. If the bridge could not bind, the opencode server may still hold an old Paseo tool definition: see "Recovery" in the README. To archive the record and import the session again, run \`agent-teams team attach --recover\`.`);
          }
          agent = await recover(agent, reloadError);
        }
        reopened = await waitIdle(paseo, agent.id, { ...deps.timing, timeoutMs: deps.timing?.timeoutMs ?? REOPEN_WAIT_MS });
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

/**
 * Puts back what attach itself wrote in team.json (the team's name, workspace, directory, server, ended mark, orchestrator and its
 * roster entry), field by field, from the record as it is now under the team's lock, and only a field that still holds exactly what
 * attach wrote: a later change to it stays. Whatever else was written since (the project, members, health, panes) stays too.
 * `before` is the record the write's builder read under the lock (not a copy taken earlier: a change committed while attach was
 * working is part of it), `wrote` the record it made; without them (attach failed before it got there) nothing is touched, not even read.
 * Returns how team.json is described in the error.
 */
export function rollBackTeam(store: TeamStore, before: AdoptedTeam | undefined, wrote: AdoptedTeam | undefined): string {
  if (!before || !wrote) return 'is as it was';
  const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
  store.update(before.id, now => {
    const put = <K extends 'name' | 'workspaceId' | 'directory' | 'serverId' | 'endedAt' | 'orchestrator'>(key: K) => {
      if (same(now[key], before[key])) return;
      if (!same(now[key], wrote[key])) return;
      if (before[key] === undefined) delete now[key]; else now[key] = structuredClone(before[key]) as AdoptedTeam[K];
    };
    for (const key of ['name', 'workspaceId', 'directory', 'serverId', 'endedAt', 'orchestrator'] as const) put(key);
    const is = (m: { label: string }) => m.label === ORCHESTRATOR_LABEL;
    const was = before.members.find(is);
    const mine = wrote.members.find(is);
    const there = now.members.find(is);
    if (same(there, was)) return;
    if (!same(there, mine)) return;
    const others = now.members.filter(m => !is(m));
    if (was) others.splice(Math.min(before.members.indexOf(was), others.length), 0, structuredClone(was));
    now.members = others;
  });
  return 'is as it was, apart from what was written to it since';
}
