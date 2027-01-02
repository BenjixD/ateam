// `team takeover <team>`: the user lost the session that was a team's orchestrator and opened a new one. One command moves the whole
// team onto the new session: rehome (team.json names the new session, the old orchestrator's agent is archived), a look at every
// member (is its agent alive? its worktree? its open tasks?), and a hand-over prompt that the new orchestrator gets as its first
// message and that tells it which members to bring back with resume_member / launch_member. PROJECT.md, goals, memory, the charter,
// consents and the tasks are never touched: tasks are addressed by label, so the new orchestrator inherits them as they are.
// The members' agents are not started from here (starting a member needs the plugin's own launch path: the charter, the model list,
// the worktree and the resume note): the orchestrator's tools do it, and this names exactly which and why.
import { existsSync, rmSync } from 'node:fs';
import { join, sep } from 'node:path';
import { type CharterMember, isRemote, type Team } from '../model';
import { isTerminalState } from '../protocol';
import { ORCHESTRATOR_LABEL } from '../shared';
import { TaskStore } from '../tasks/TaskStore';
import type { TeamStore } from '../team/store';
import { realish } from './dirs';
import type { AdoptPaseo } from './paseo';
import { type RehomeOutcome, rehomeTeam } from './rehome';
import type { SessionReader } from './session';
import { readRequest, teamOf, writeRequest } from './state';

/** What a member's agent is, as far as Paseo says. */
export type MemberState = 'alive' | 'working' | 'dead' | 'missing' | 'retired' | 'planned' | 'remote';

export interface MemberReport {
  label: string;
  state: MemberState;
  agentId?: string;
  /** Paseo's status word for a dead agent (`closed`, `error`, `archived`). */
  detail?: string;
  branch?: string;
  /** Its worktree, and whether the folder is still there. */
  worktree?: { path: string; exists: boolean };
  openTasks: string[];
  /** What the new orchestrator does for it: nothing, or the tool that brings it back. */
  action: 'none' | 'resume_member' | 'launch_member';
}

/** `idle` is an agent that has been quiet for a while (its session is taken as lost); `active` is an idle one that changed a moment ago (it answers: it is live). */
export type OrchestratorState = 'missing' | 'archived' | 'closed' | 'error' | 'idle' | 'active' | 'running' | 'initializing';

export interface TakeoverPlan {
  teamId: string;
  name: string;
  directory: string;
  sessionId: string;
  previous: { sessionId: string; agentId: string; state: OrchestratorState; /** How long the agent has been quiet, when Paseo says. */ quietFor?: number };
  members: MemberReport[];
  /** Open tasks addressed to the orchestrator: the new orchestrator answers them. */
  openForOrchestrator: string[];
}

export type TakeoverOutcome =
  | { status: 'refused'; reason: string; plan: TakeoverPlan }
  | { status: 'move-needed'; teamId: string; directory: string; sessionId: string }
  | { status: 'dry-run'; plan: TakeoverPlan; moveNeeded: boolean; /** Why a real run would be refused now. */ refusal?: string }
  | { status: 'taken-over'; plan: TakeoverPlan; rehome: Extract<RehomeOutcome, { status: 'rehomed' }>; handover: 'scheduled' }
  | { status: 'hand-over-resent'; plan: TakeoverPlan };

export interface TakeoverDeps {
  readSession: SessionReader;
  connect: () => Promise<AdoptPaseo>;
  store: TeamStore;
  scheduleActivation: (teamId: string, options: { sendRequest: boolean }) => void;
  now?: () => Date;
  /** How long an idle orchestrator agent has to be quiet before its session is taken as lost (default 30 minutes). */
  quietMs?: number;
}

export interface TakeoverInput {
  teamId: string;
  sessionId: string;
  dryRun?: boolean;
  /** Takes over although the old orchestrator's agent is idle (it may be the session the user still has open elsewhere). A running one is never taken. */
  force?: boolean;
  /** What the user said when they opened this session: the new orchestrator gets it with the hand-over, it is their request now. */
  task?: string;
}

export const QUIET_MS = 30 * 60_000;
const LIVE_ORCHESTRATOR = new Set<OrchestratorState>(['active', 'running', 'initializing']);

function orchestratorState(agent: { archived: boolean; status: string; updatedAt?: string } | undefined, now: number, quietMs: number): OrchestratorState {
  if (!agent) return 'missing';
  if (agent.archived) return 'archived';
  if (agent.status === 'idle') {
    const changed = agent.updatedAt ? Date.parse(agent.updatedAt) : NaN;
    return Number.isFinite(changed) && now - changed < quietMs ? 'active' : 'idle';
  }
  return ['closed', 'error', 'running', 'initializing'].includes(agent.status) ? agent.status as OrchestratorState : 'idle';
}

const ago = (ms: number) => ms < 90_000 ? 'a moment ago' : `${Math.round(ms / 60_000)} minutes ago`;

/** Why the old orchestrator may not be taken over now, if it may not: one line that says which session leads the team. */
function refusal(previous: TakeoverPlan['previous'], team: Team, force?: boolean): string | undefined {
  if (!LIVE_ORCHESTRATOR.has(previous.state)) return undefined;
  const open = `cd ${team.directory} && opencode -s ${previous.sessionId}`;
  if (previous.state !== 'active') return `team "${team.name}" has a live orchestrator: session ${previous.sessionId} is running a turn now, so it stays the orchestrator (open it with \`${open}\`; this session stays a plain one).`;
  if (force) return undefined;
  return `team "${team.name}" already has an orchestrator that answers: session ${previous.sessionId} (active ${previous.quietFor === undefined ? 'just now' : ago(previous.quietFor)}). Open it with \`${open}\`; this session stays a plain one. If that session is lost, ask again once it has been quiet for ${Math.round(QUIET_MS / 60_000)} minutes.`;
}

const inside = (path: string, root: string) => path === root || path.startsWith(root.endsWith(sep) ? root : root + sep);

/**
 * The team a session opened in a project folder belongs to: the one whose folder holds the session's, when the user does not know the old session id.
 * A team that has ended, or that this very session already leads, is not a candidate.
 */
export function teamForDirectory(store: TeamStore, directory: string, sessionId: string): { team?: Team; candidates: Team[]; own?: Team } {
  const dir = realish(directory);
  const hits = store.list().filter(team => team.orchestrator && !team.endedAt && inside(dir, realish(team.directory)));
  const own = hits.find(team => team.orchestrator!.sessionId === sessionId);
  const others = hits.filter(team => team !== own);
  const exact = others.filter(team => realish(team.directory) === dir);
  const pick = exact.length ? exact : others;
  return { candidates: pick, ...(pick.length === 1 ? { team: pick[0] } : {}), ...(own ? { own } : {}) };
}

export type AutoTarget = { kind: 'none' } | { kind: 'team'; team: Team } | { kind: 'ambiguous'; candidates: Team[] };

/** What adopt does in this folder: take over a team found here, stop because several are, or go on as always (`ownId` is the team adopt would make for this session). */
export function autoTarget(store: TeamStore, directory: string, sessionId: string, ownId: string): AutoTarget {
  const found = teamForDirectory(store, directory, sessionId);
  // This session leads a team it took over (its id is not the one adopt would make): adopt must not make another.
  if (found.own && found.own.id !== ownId) return { kind: 'team', team: found.own };
  if (found.candidates.length > 1) return { kind: 'ambiguous', candidates: found.candidates };
  if (!found.team || found.team.id === ownId) return { kind: 'none' };
  return { kind: 'team', team: found.team };
}

const charterOf = (team: Team, label: string): CharterMember | undefined => team.charter?.members.find(m => m.label === label);

/** Reads the team and Paseo, changes nothing. */
export async function surveyTeam(deps: Pick<TakeoverDeps, 'store' | 'now' | 'quietMs'>, paseo: AdoptPaseo, team: Team, sessionId: string): Promise<TakeoverPlan> {
  const previous = team.orchestrator!;
  const tasks = new TaskStore(id => deps.store.folder(id));
  const open = (label: string): string[] => {
    try {
      return tasks.list(team.id, { to: label, unordered: true }).filter(task => !isTerminalState(task.status.state)).map(task => task.id).sort();
    } catch {
      return [];
    }
  };

  const members: MemberReport[] = [];
  for (const entry of team.members) {
    if (entry.label === ORCHESTRATOR_LABEL) continue;
    const worktree = entry.worktree ?? charterOf(team, entry.label)?.checkout;
    const base = {
      label: entry.label, agentId: entry.agentId, openTasks: open(entry.label),
      ...(worktree ? { branch: worktree.branch, worktree: { path: worktree.path, exists: existsSync(worktree.path) } } : {}),
    };
    if (isRemote(team, entry)) { members.push({ ...base, state: 'remote', detail: `on host ${entry.host ?? entry.serverId}: not checked from here`, action: 'none' }); continue; }
    const agent = await paseo.get(entry.agentId);
    if (!agent) members.push({ ...base, state: 'missing', detail: 'no such agent in Paseo', action: 'resume_member' });
    else if (agent.archived || agent.status === 'closed' || agent.status === 'error') members.push({ ...base, state: 'dead', detail: agent.archived ? 'archived' : agent.status, action: 'resume_member' });
    else members.push({ ...base, state: agent.status === 'running' || agent.status === 'initializing' ? 'working' : 'alive', action: 'none' });
  }
  // Charter members with no roster entry: retired ones (resume_member) and planned ones that were to start with the team (launch_member).
  for (const planned of team.charter?.members ?? []) {
    if (planned.label === ORCHESTRATOR_LABEL || team.members.some(m => m.label === planned.label) || planned.state === 'active') continue;
    const checkout = planned.checkout;
    const worktree = checkout ? { worktree: { path: checkout.path, exists: existsSync(checkout.path) }, branch: checkout.branch } : {};
    if (planned.state === 'retired') members.push({ label: planned.label, state: 'retired', ...(planned.resume ? { agentId: planned.resume.agentId } : {}), ...worktree, ...(planned.resume?.branch && !worktree.branch ? { branch: planned.resume.branch } : {}), openTasks: open(planned.label), action: 'none' });
    else members.push({ label: planned.label, state: 'planned', ...worktree, openTasks: open(planned.label), action: planned.start === 'now' ? 'launch_member' : 'none' });
  }

  const old = await paseo.get(previous.agentId);
  const now = (deps.now?.() ?? new Date()).getTime();
  return {
    teamId: team.id, name: team.name, directory: team.directory, sessionId,
    previous: { sessionId: previous.sessionId, agentId: previous.agentId, state: orchestratorState(old, now, deps.quietMs ?? QUIET_MS), ...(old?.updatedAt && Number.isFinite(Date.parse(old.updatedAt)) ? { quietFor: Math.max(0, now - Date.parse(old.updatedAt)) } : {}) },
    members, openForOrchestrator: open(ORCHESTRATOR_LABEL),
  };
}

export const memberLine = (m: MemberReport): string => {
  const tasks = m.openTasks.length ? `, open tasks ${m.openTasks.join(' ')}` : '';
  const where = m.worktree ? `, worktree ${m.worktree.path}${m.worktree.exists ? '' : ' (MISSING: resume_member makes it again)'} on ${m.branch}` : m.branch ? `, branch ${m.branch}` : '';
  const state = { alive: 'alive, idle', working: 'alive, working', dead: `DEAD (${m.detail})`, missing: 'DEAD (its agent is gone)', retired: 'retired', planned: 'not started', remote: `on another host (${m.detail})` }[m.state];
  const todo = m.action === 'resume_member' ? ` -> call resume_member("${m.label}")` : m.action === 'launch_member' ? ` -> call launch_member("${m.label}")` : '';
  return `- ${m.label}: ${state}${where}${tasks}${todo}`;
};

/** The first message of the new orchestrator. It says what is kept and what to do now, and nothing the tools do not back. */
export function handoverPrompt(plan: TakeoverPlan, paths: { teamFile: string; projectFile: string }, task?: string): string {
  const bring = plan.members.filter(m => m.action !== 'none');
  return [
    `[takeover] You are now the orchestrator of the team "${plan.name}" (${plan.teamId.slice(0, 8)}). The session that led it (${plan.previous.sessionId}) was lost or replaced; this is a hand-over, not a new team: the user's approval of the team stands, do not propose a team or call approve_team again.`,
    `Kept as it was: the charter and TEAM.md (${paths.teamFile}), PROJECT.md with its goals and memory (${paths.projectFile}), the permissions and the user's consents, every task (they are addressed by label, so they are yours and the members' as before), and each member's worktree and branch.`,
    'Members now:',
    ...plan.members.map(memberLine),
    plan.openForOrchestrator.length ? `Open tasks addressed to you (members wait for your answer): ${plan.openForOrchestrator.join(' ')}.` : 'No open task is addressed to you.',
    'Do this now, in order, and keep each report to one line:',
    `1. Read TEAM.md and PROJECT.md, and call team_state: the goals, the members and the open work there are where the team stands.`,
    bring.length
      ? `2. Bring back the members marked above: ${bring.map(m => `${m.action}("${m.label}")`).join(', ')}. resume_member reloads a dead agent, else restores its own conversation, else starts a fresh one of the same label on its worktree and branch with a note of what it did and its open tasks; it hands those open tasks over itself, so do not resend them.`
      : '2. Every member is alive or retired: there is nothing to bring back. Do not restart a member that is working.',
    '3. Call task_list for the open tasks; answer the ones addressed to you, and do not resend or cancel a task a live member holds.',
    '4. Your first reply to the user is a where-we-are summary built from team_state, in a few lines: each goal and how far it is, each member (kept running, brought back, retired) and what it holds, what waits on the user. It is not a setup dialogue: ask nothing unless you are blocked. Then carry on with the project. Work a member did is never redone by you.',
    ...(task?.trim() ? [`The user opened this session with: ${JSON.stringify(task.trim().slice(0, 4000))}. It is their request now: answer it after step 3, within the team's work.`] : []),
    'What is not carried over: the previous orchestrator\'s conversation (read PROJECT.md and the team state instead), and folder grants the user gave in that session (a member that needs one asks again).',
  ].join('\n');
}

export async function takeoverTeam(deps: TakeoverDeps, input: TakeoverInput): Promise<TakeoverOutcome> {
  const { store } = deps;
  const team = teamOf(store, input.teamId);
  if (!team?.orchestrator) throw new Error(`no adopted team ${input.teamId}. \`ateam team takeover\` moves a team whose orchestrator was a session adopted with \`team adopt\`; a team started with \`team start --spawn\` has a Paseo agent as its orchestrator: open it with \`ateam team pane ${input.teamId} orchestrator\`.`);
  if (team.endedAt) throw new Error(`team ${team.id} has ended (\`team end\`): it has no orchestrator to take over. \`ateam team attach ${team.id.slice(0, 8)}\` from its session brings it back.`);
  const previous = team.orchestrator;
  const sessionId = input.sessionId;

  // The same session again: the hand-over may not have been sent (the helper died); send it, nothing else.
  if (sessionId === previous.sessionId) {
    const request = readRequest(store, team.id);
    if (!request?.prompt || request.promptSentAt) throw new Error(`session ${sessionId} already is the orchestrator of team ${team.id} and has its hand-over: run \`ateam team attach ${team.id.slice(0, 8)}\` to reopen it.`);
    if (input.dryRun) return { status: 'dry-run', plan: await plan(deps, team, sessionId), moveNeeded: false };
    const found = await plan(deps, team, sessionId);
    // The text on disk was written for another session (a takeover that lost the race wrote it last): this session's own takes its place.
    if (request.promptFor !== undefined && request.promptFor !== sessionId) {
      const { promptSentAt: _sent, ...rest } = request;
      writeRequest(store, team.id, { ...rest, prompt: handoverPrompt(found, { teamFile: store.teamFilePath(team.id), projectFile: store.projectFilePath(team.id) }, input.task), promptFor: sessionId });
    }
    deps.scheduleActivation(team.id, { sendRequest: true });
    return { status: 'hand-over-resent', plan: found };
  }

  const session = await deps.readSession(sessionId);
  if (session.parentId) throw new Error(`session ${sessionId} is a subagent's: run \`team takeover\` in the main session.`);
  const moveNeeded = realish(session.directory) !== realish(team.directory);

  const found = await plan(deps, team, sessionId);
  const reason = refusal(found.previous, team, input.force);
  if (input.dryRun) return { status: 'dry-run', plan: found, moveNeeded, ...(reason ? { refusal: reason } : {}) };
  if (reason) return { status: 'refused', reason, plan: found };
  if (moveNeeded) return { status: 'move-needed', teamId: team.id, directory: team.directory, sessionId };

  // The hand-over is written before rehome changes team.json, so a command that stops after the change still finds it to send (rerun: the same session gets it).
  // It is marked with the session it is for: two takeovers at once share request.json, and only the one team.json ends up naming may send (activate checks), or undo.
  const before = readRequest(store, team.id);
  const text = handoverPrompt(found, { teamFile: store.teamFilePath(team.id), projectFile: store.projectFilePath(team.id) }, input.task);
  const writeMine = () => {
    const current = readRequest(store, team.id) ?? before ?? { sessionId, directory: team.directory, name: team.name, createdAt: team.createdAt };
    const { promptSentAt: _sent, ...rest } = current;
    writeRequest(store, team.id, { ...rest, sessionId, directory: team.directory, prompt: text, promptFor: sessionId });
  };
  writeMine();
  const undo = () => {
    // Only what this command wrote: another takeover that got further owns the request now.
    if (readRequest(store, team.id)?.promptFor !== sessionId) return;
    if (before) writeRequest(store, team.id, before); else rmSync(join(store.folder(team.id), 'request.json'), { force: true });
  };
  let rehome: Awaited<ReturnType<typeof rehomeTeam>>;
  try {
    rehome = await rehomeTeam({ readSession: deps.readSession, connect: deps.connect, store, scheduleActivation: () => undefined, ...(deps.now ? { now: deps.now } : {}) }, { teamId: team.id, sessionId });
  } catch (error) {
    // Stopped after team.json already names the new session: the hand-over stays, a rerun from this session sends it.
    if (teamOf(store, team.id)?.orchestrator?.sessionId !== sessionId) undo();
    throw error;
  }
  if (rehome.status !== 'rehomed') { undo(); return { status: 'move-needed', teamId: rehome.teamId, directory: rehome.directory, sessionId }; }
  // team.json names this session now. Another takeover may have overwritten request.json between the write above and the commit: put this session's hand-over back.
  await store.exclusive(team.id, async () => {
    const current = readRequest(store, team.id);
    if (teamOf(store, team.id)?.orchestrator?.sessionId === sessionId && current?.promptFor !== sessionId) writeMine();
  });
  deps.scheduleActivation(team.id, { sendRequest: true });
  return { status: 'taken-over', plan: found, rehome, handover: 'scheduled' };
}

/** One survey with its own connection (closed again): what the command reads before it changes anything. */
async function plan(deps: TakeoverDeps, team: Team, sessionId: string): Promise<TakeoverPlan> {
  const paseo = await deps.connect();
  try {
    return await surveyTeam(deps, paseo, team, sessionId);
  } finally {
    await paseo.close();
  }
}
