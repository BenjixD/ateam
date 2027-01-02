// `team adopt`: the user's own opencode session becomes the team's orchestrator (no new pane, no hand-off).
//
// Two runs, because the CLI cannot call the model's `session.move` tool and Paseo's bridge only binds tools in the session's own
// directory (spike C1). Run 1 prepares the folder and says what to do; run 2, once the session is in the folder, imports it.
// Every step is safe to repeat. Nothing here reloads or archives the session it is running in: that interrupts the turn.
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import type { RosterMember } from '../model';
import { ORCHESTRATOR_LABEL, projectDir, safeMessage } from '../shared';
import type { TeamStore } from '../team/store';
import { checkProjectDir, realish } from './dirs';
import { teamIdForSession } from './ids';
import { importSessionHere, isCwdMismatch, ownsImport } from './import';
import { ADOPT_PROVIDER, type AdoptPaseo, type AgentInfo } from './paseo';
import type { SessionReader } from './session';
import { adoptLabels, adoptMetadata, LABEL_NONCE, LABEL_TEAM, type AdoptedTeam, type AdoptRequest, readRequest, teamOf, writeRequest } from './state';
import { archiveSuperseded, type SupersededOutcome } from './superseded';
import { verifyOrchestrator, type Check } from './verify';

interface AdoptInput {
  sessionId: string;
  template?: string;
  task?: string;
  name?: string;
  /** Absent: ~/.agent-teams/projects/<id>. */
  dir?: string;
  allowDir?: boolean;
  /** The caller's working directory, for the folder check. */
  cwd?: string;
  env?: NodeJS.ProcessEnv;
}

export interface AdoptDeps {
  readSession: SessionReader;
  connect: () => Promise<AdoptPaseo>;
  store: TeamStore;
  /** Starts the detached helper that waits for the session to be idle, reloads it and sends the first prompt. */
  scheduleActivation: (teamId: string) => void;
  now?: () => Date;
}

export type AdoptOutcome =
  | { status: 'move-needed'; teamId: string; directory: string; superseded?: SupersededOutcome['archived'] }
  | { status: 'adopted' | 'already-adopted'; teamId: string; directory: string; agentId: string; activation: 'scheduled' | 'none'; checks: Check[]; superseded?: SupersededOutcome['archived'] };

const sameSecret = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

/**
 * An active agent that is exactly what this adoption's import made. The session, provider, folder and team label are all guessable
 * by another local caller, so they prove nothing: the agent must carry the random single-use nonce only our request.json (0600) and
 * our import's labels hold.
 */
export function ownsPartialImport(agent: AgentInfo, expected: { sessionId: string; teamId: string; directory: string; nonce: string | undefined }): boolean {
  const seen = agent.labels[LABEL_NONCE];
  return Boolean(expected.nonce) && typeof seen === 'string' && sameSecret(seen, expected.nonce!)
    && agent.provider === ADOPT_PROVIDER
    && agent.sessionId === expected.sessionId
    && realish(agent.cwd) === realish(expected.directory)
    && agent.labels[LABEL_TEAM] === expected.teamId;
}

const ALREADY_IMPORTED = /already imported/i;
const ALREADY_BOUND = /already bound/i;

/** Paseo's refusals on import, said so that the user knows what to do. Nothing is retried or forced: a binding is never stolen. */
export function explainImportError(error: Error, sessionId: string, folder?: string): Error {
  const reason = safeMessage(error);
  if (isCwdMismatch(error)) return new Error(`session ${sessionId} is imported in Paseo from another folder than the one it is in now${folder ? ` (${folder})` : ''} (${reason}). Open it from its own folder: \`cd <that folder> && opencode -s ${sessionId}\`, or move it with the session.move tool.`);
  if (ALREADY_BOUND.test(error.message)) return new Error(`session ${sessionId} is bound to another Paseo bridge or agent (${reason}). Leave it as it is: archive that agent yourself if it is the one to replace, or attach to it.`);
  if (ALREADY_IMPORTED.test(error.message)) return new Error(`session ${sessionId} is already a Paseo agent (${reason}); look it up with \`ateam team attach\`.`);
  return new Error(reason);
}

export async function adoptTeam(deps: AdoptDeps, input: AdoptInput): Promise<AdoptOutcome> {
  const { store } = deps;
  const now = () => (deps.now?.() ?? new Date()).toISOString();
  const sessionId = input.sessionId;
  const teamId = teamIdForSession(sessionId);

  const session = await deps.readSession(sessionId);
  if (session.parentId) throw new Error(`session ${sessionId} is a subagent's (its parent is ${session.parentId}): run \`team adopt\` in the main session.`);

  const known = teamOf(store, teamId);
  const saved = readRequest(store, teamId);
  const directory = input.dir
    ? checkProjectDir(input.dir, { allowDir: input.allowDir, cwd: input.cwd })
    : known?.directory ?? saved?.directory ?? projectDir(teamId, input.env);
  const request: AdoptRequest = {
    sessionId,
    directory,
    ...pick(input.template ?? saved?.template, 'template'),
    ...pick(input.task ?? saved?.task, 'task'),
    ...pick(input.name ?? saved?.name ?? known?.name, 'name'),
    createdAt: saved?.createdAt ?? now(),
    ...(saved?.promptSentAt ? { promptSentAt: saved.promptSentAt } : {}),
    ...(saved?.nonce ? { nonce: saved.nonce } : {}),
  };

  const paseo = await deps.connect();
  try {
    const serverId = await paseo.serverId();
    await paseo.ensureProvider();

    // An agent of a team that has ended, still active on the session (its unbind never got to run), is archived first: it is no one's orchestrator.
    const cleared = await archiveSuperseded(store, paseo, sessionId, { keep: known?.orchestrator?.agentId, serverId });
    const found = cleared.agent;
    if (found && !found.archived) {
      if (known?.orchestrator?.agentId === found.id && found.provider === ADOPT_PROVIDER) {
        return await finish('already-adopted', found, await ensureBoundary(deps.store, paseo, known));
      }
      // An earlier attempt of this adoption imported the session and stopped before team.json: finish it, never refuse our own leftovers.
      if (!known?.orchestrator && ownsPartialImport(found, { sessionId, teamId, directory: session.directory, nonce: saved?.nonce })) return await complete(found);
      throw new Error(`session ${sessionId} is already the Paseo agent ${found.id} (provider ${found.provider}), and not this team's orchestrator. It was left as it is: archive that agent first if it should be replaced${cleared.left?.agentId === found.id ? ` (it was the orchestrator of team ${cleared.left.teamId.slice(0, 8)}, which has ended, but ${cleared.left.reason})` : ''}.`);
    }
    if (found && found.provider !== ADOPT_PROVIDER) throw new Error(`session ${sessionId} has an archived Paseo agent on provider ${found.provider}: importing it as ${ADOPT_PROVIDER} would not work. Restore or delete that agent first.`);

    if (realish(session.directory) !== realish(directory)) {
      mkdirSync(directory, { recursive: true });
      writeRequest(store, teamId, request);
      return { status: 'move-needed', teamId, directory, ...(cleared.archived.length ? { superseded: cleared.archived } : {}) };
    }

    // The request is on disk before the import, so a run that dies in between is found and finished by the next one.
    const nonce = saved?.nonce ?? randomBytes(24).toString('hex');
    request.nonce = nonce;
    writeRequest(store, teamId, request);
    let agent: AgentInfo;
    try {
      agent = await importSessionHere(paseo, { sessionId, cwd: session.directory, labels: adoptLabels(teamId, nonce) }, ownsImport(deps.store, sessionId));
    } catch (error) {
      // The import may have made the agent before it failed (a dropped connection, a late error): pick it up if it is exactly ours.
      const made = await paseo.findBySession(sessionId).catch(() => undefined);
      if (made && !made.archived && ownsPartialImport(made, { sessionId, teamId, directory: session.directory, nonce })) return await complete(made);
      throw explainImportError(error as Error, sessionId, session.directory);
    }
    return await complete(agent);

    function consumeNonce() {
      const { nonce: _used, ...rest } = readRequest(store, teamId) ?? request;
      writeRequest(store, teamId, rest);
    }

    async function complete(agent: AgentInfo): Promise<AdoptOutcome> {
      // team.json first, metadata last: the agent is only an orchestrator once both say so, so a half-done adoption has no orchestrator tools.
      // The boundary is read before team.json says there is an orchestrator, so no yes can be counted from before it.
      const boundarySeq = await paseo.timelineSeq(agent.id);
      const team = writeTeam(deps, { teamId, request, agent, serverId, boundarySeq, previous: known, title: session.title });
      consumeNonce();
      try {
        await paseo.setMetadata(agent.id, adoptMetadata(teamId));
        if (agent.workspaceId) await paseo.setWorkspaceMetadata(agent.workspaceId, { team: { id: teamId } });
      } catch (error) {
        throw new Error(`the session is imported as agent ${agent.id} and recorded in team ${teamId}, but its team metadata could not be set (${safeMessage(error)}). Run \`ateam team attach\` to finish.`);
      }
      return await finish('adopted', agent, team);
    }

    async function finish(status: 'adopted' | 'already-adopted', agentInfo: AgentInfo, adopted: AdoptedTeam): Promise<AdoptOutcome> {
      const current = (await paseo.get(agentInfo.id)) ?? agentInfo;
      const checks = verifyOrchestrator({ team: adopted, agent: current, sessionId, sessionDirectory: session.directory, serverId });
      const pending = !readRequest(store, teamId)?.promptSentAt && Boolean(request.template || request.task);
      const activation = status === 'adopted' || pending ? 'scheduled' : 'none';
      if (activation === 'scheduled') deps.scheduleActivation(teamId);
      return { status, teamId, directory: adopted.directory, agentId: agentInfo.id, activation, checks, ...(cleared.archived.length ? { superseded: cleared.archived } : {}) };
    }
  } finally {
    await paseo.close();
  }
}

const pick = <K extends string>(value: string | undefined, key: K): Partial<Record<K, string>> => (value?.trim() ? ({ [key]: value } as Record<K, string>) : {});

/** team.json for the adopted session: a new team, or the old record of the same session made current. */
export function writeTeam(deps: Pick<AdoptDeps, 'store' | 'now'>, args: { teamId: string; request: AdoptRequest; agent: AgentInfo; serverId: string; boundarySeq: number; previous?: AdoptedTeam; title?: string; onBuilt?: (built: { preimage: AdoptedTeam; wrote: AdoptedTeam }) => void; guard?: (current: AdoptedTeam | undefined) => void }): AdoptedTeam {
  const at = (deps.now?.() ?? new Date()).toISOString();
  const { teamId, request, agent, serverId, previous } = args;
  const same = previous?.orchestrator?.sessionId === request.sessionId && previous.orchestrator.agentId === agent.id;
  const member: RosterMember = { label: ORCHESTRATOR_LABEL, serverId, agentId: agent.id, provider: 'opencode', addedAt: previous?.members.find(m => m.label === ORCHESTRATOR_LABEL)?.addedAt ?? at };
  // Built from the record as it is under the team's lock, when there is an old one: a change made since the caller read it is kept.
  return deps.store.upsert(teamId, found => {
    args.guard?.(found as AdoptedTeam | undefined);
    const from = previous ? ((found as AdoptedTeam | undefined) ?? previous) : undefined;
    const team: AdoptedTeam = {
      ...(from ?? { createdAt: at, members: [] }),
      id: teamId,
      name: request.name ?? from?.name ?? args.title ?? teamId,
      workspaceId: agent.workspaceId,
      directory: request.directory,
      serverId,
      members: [...(from?.members ?? []).filter(m => m.label !== ORCHESTRATOR_LABEL), member],
      // The same agent keeps its adoption time and boundary (its sequence numbers only grow); another agent for the session starts over.
      orchestrator: { sessionId: request.sessionId, agentId: agent.id, serverId, adoptedAt: same ? previous.orchestrator!.adoptedAt : at, boundarySeq: same && previous.orchestrator!.boundarySeq !== undefined ? previous.orchestrator!.boundarySeq : args.boundarySeq },
    };
    delete team.endedAt;
    // The record the builder read under the lock, and the one it made: a rollback restores the first, where the second is still there.
    if (from) args.onBuilt?.({ preimage: structuredClone(from), wrote: structuredClone(team) });
    return team;
  }) as AdoptedTeam;
}

/**
 * A record from before `boundarySeq` existed gets it now, from the end of the agent's timeline today: everything up to here counts
 * as the earlier conversation, so a yes to a team has to be given again. That is the safe side; there is no way to tell better.
 */
export async function ensureBoundary(store: TeamStore, paseo: Pick<AdoptPaseo, 'timelineSeq'>, team: AdoptedTeam): Promise<AdoptedTeam> {
  const orchestrator = team.orchestrator;
  if (!orchestrator || orchestrator.boundarySeq !== undefined) return team;
  const boundarySeq = await paseo.timelineSeq(orchestrator.agentId);
  return store.update(team.id, current => { if (current.orchestrator) current.orchestrator.boundarySeq = boundarySeq; }) ?? team;
}
