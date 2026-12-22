// launch_member: the orchestrator starts a charter member as a Paseo agent in the team workspace.
// The plugin's hooks do the rest, as for any agent created there: the member joins on its team provider, is recorded,
// and starts it (no pane opens: the user opens one by clicking the member in the sidebar).
import { existsSync } from 'node:fs';
import { dirname } from 'node:path';
import type { PaseoApi } from '@getpaseo/client';
import { defineAgentTool } from '@getpaseo/plugin/server';
import { z } from 'zod';
import { readTextFile, sleep as defaultSleep } from '../shared';
import { agentName, summarize } from './names';
import { packBlock, packDir, packKindOf } from './pack';
import { orchestratorMember, type Provider, type CharterMember, destinationsBrief, type RosterMember, type Team, WORKERS_DONT_ORCHESTRATE, type WorktreeInfo } from '../model';
import type { TaskService } from '../tasks';
import { createMemberWorktree, explainWorktreeError, planWorktree, type Git, runGit, worktreeSource } from '../worktrees';
import { failed, Identity, orchestratorCaller } from './identity';
import { readTeamMeta, type TeamMeta, teamMetaValue } from './meta';
import { buildTeamPrompt, LAUNCH_TOOL, PROJECT_TOOL } from './prompt';
import { checkBrief, teamText } from './briefCheck';
import { confirmedByUser } from './confirm';
import { readRequest } from '../adopt/state';
import { baseProvider, ensureTeamProviders, exactProvider, toTeamProvider } from './providers';
import type { PolicyProvider } from './policy';
import type { RemoteSupport } from './remote';
import { markCharterMember, recordStartFailure } from '../teams/charter';
import { NO_LIST, providerRefusal, type AllowedModels } from '../models';
import { recordMember } from './roster';
import { approvalSetup, needsStrictSetup, teamToolPolicy } from './setup';
import type { TeamStore } from './store';

/** What a member runs on when neither its charter entry nor the team names a model: a capable, cheaper model than the orchestrator's. */
const DEFAULT_WORKER_MODEL: Partial<Record<Provider, string>> = {
  opencode: 'anthropic/claude-sonnet-5-5',
  claude: 'claude-sonnet-5-5',
};

const isProvider = (value: string): value is Provider => value === 'claude' || value === 'opencode' || value === 'codex';

/** The Paseo provider string for a member: `<provider>[/<model>]`. The provider is the charter member's, else the orchestrator's. */
export function memberProvider(member: CharterMember, orchestratorProvider: string | undefined): string {
  const base = orchestratorProvider ? baseProvider(orchestratorProvider) : 'opencode';
  const provider: Provider = member.provider ?? (isProvider(base) ? base : 'opencode');
  const model = member.model ?? DEFAULT_WORKER_MODEL[provider];
  return model ? `${provider}/${model}` : provider;
}

/** Refuses a new agent on a model (any provider: Claude Code and Codex names map to list entries) that is off the user's allowed-models list; a member that already exists is never stopped for it. */
function assertAllowed(deps: Pick<LaunchDeps, 'allowedModels'>, provider: string, label: string): void {
  const why = providerRefusal(provider, (deps.allowedModels ?? (() => NO_LIST))(), label);
  if (why) throw new Error(`Not launched: ${why}`);
}

/** `provider/model` for Paseo, which has no "default model" form: a provider with no model of ours gets the one Paseo's list marks as its default, else its first. */
export async function withModel(paseo: PaseoApi, provider: string): Promise<string> {
  if (provider.includes('/')) return provider;
  const { models, error } = await paseo.providers.listModels(provider);
  const choice = (models ?? []).find(model => model.isDefault) ?? (models ?? []).find(model => !model.legacy && model.isSelectable !== false) ?? models?.[0];
  if (!choice) throw new Error(`No model to start ${provider} with${error ? ` (${error})` : ''}: give the member a model in the template.`);
  return `${provider}/${choice.id}`;
}

function render(text: string, values: Record<string, string>): string {
  return text.replace(/\{\{(\w+)\}\}/g, (whole, key: string) => values[key] ?? whole);
}

export interface LaunchInput {
  member: string;
  brief?: string;
  briefFile?: string;
  /** Its own git worktree and branch; absent: the charter member's `worktree`. */
  worktree?: boolean;
  /** An existing branch to continue in its worktree (a pull request's head branch) instead of a new `feat/<label>`. */
  branch?: string;
  /** A connected Paseo host to run it on (label or server id); absent: the charter member's `host`, else this machine. */
  host?: string;
  /** Its directory on that host; absent: the charter member's `cwd`. */
  cwd?: string;
  /** Its first task: it rides in the first prompt with its task id, so the member starts on it at once. */
  task?: string;
  taskFile?: string;
}

export interface LaunchDeps {
  store: TeamStore;
  tasks: TaskService;
  git?: Git;
  /** How long to wait for the member to be recorded on the team after it is created. */
  recordedWithinMs?: number;
  sleep?: (ms: number) => Promise<void>;
  /** Connected hosts: without it a member can only run on this machine. */
  remote?: RemoteSupport;
  templatesDir?: () => Promise<string>;
  /** The user's allowed-models list, read when a member starts. Default: none, so every model is allowed. */
  allowedModels?: () => AllowedModels;
  now?: () => Date;
  /** Who the caller is (identity.ts). Default: one over `store`. */
  identity?: Identity;
  /** How long to watch a new member for a start that fails (a model or provider that is refused). Default 10 s. */
  startCheckMs?: number;
  /** For a member that is on the roster but dead: brings it back instead of refusing (health.ts). */
  health?: { revive(paseo: PaseoApi, team: Team, label: string): Promise<{ agentId: string; message: string } | undefined> };
}

/** What only the plugin itself passes (a replacement for a member that stopped), never the orchestrator. */
export interface LaunchOptions {
  /** The worktree of the member this one replaces: it is used as it is, with the earlier work in it. */
  reuseWorktree?: WorktreeInfo;
  /** Run on the provider's own default model: the charter's model was refused. */
  defaultModel?: boolean;
  /** The member already existed (its dead agent is replaced): it keeps its model even when the user's allowed-models list does not name it. Only a new member is checked. */
  existing?: boolean;
}

/** What the member is called: its label and, in at most six words, what it is for (the brief it was launched with, else its role). */
function memberName(planned: CharterMember, input: Pick<LaunchInput, 'brief' | 'briefFile'>): string {
  let brief = input.brief;
  if (input.briefFile) {
    try {
      brief = readTextFile(input.briefFile, 'briefFile');
    } catch {
      // The prompt reports an unreadable file; the name falls back to the role.
    }
  }
  return agentName(planned.label, summarize(brief ?? '') || summarize(planned.role));
}

/** The first prompt of a member: who it is, the charter's brief for it, and the orchestrator's additions, with the placeholders filled in. */
function firstPromptOf(team: Team, memberId: string, input: Pick<LaunchInput, 'brief' | 'briefFile' | 'branch'>, teamFile: string, worktree?: WorktreeInfo, remoteHost?: string, taskPrompt?: string): string {
  const member = team.charter!.members.find(m => m.label === memberId)!;
  const given = input.briefFile ? readTextFile(input.briefFile, 'briefFile') : input.brief?.trim();
  const destinations = member.kind === 'communicator' ? destinationsBrief(team.charter!.destinations) : undefined;
  const text = [
    remoteHost ? undefined : `You are {{label}} on {{teamName}}: {{role}}. Read {{teamFile}} first. ${WORKERS_DONT_ORCHESTRATE}`,
    packBlock(packKindOf(member), remoteHost ? null : packDir() ?? null),
    worktree ? `You work in your own git worktree ${worktree.path} on the branch ${worktree.branch}; stay in it. Commit your work and push the branch before you report a task done (and open a pull request when the repository is on GitHub): your worktree is only closed once everything is pushed.` : undefined,
    worktree && input.branch ? `${worktree.branch} is existing work you continue: read its recent commits (and its pull request, if it has one) before you change anything, push to the same branch, and don't open a second pull request for it.` : undefined,
    remoteHost ? undefined : `Finish every task with task_update completed: one sentence of result and, for a deliverable (review, findings, plan), the path of its file in ${dirname(teamFile)}/reports/ as an artifact. Never only in chat.${worktree ? ` Report your worktree (${worktree.path}) and branch as artifacts of your task_update as soon as you start, and the pull request url when you open it.` : ''}`,
    member.context,
    given,
    destinations,
  ].filter(Boolean).join('\n\n');
  const rendered = render(text, { label: memberId, teamName: team.name, projectName: team.name /* the old name, still filled in */, role: member.role, teamFile });
  // The task is the orchestrator's text as sent: it is not a template, so a `{{label}}` in it stays as written, as in task_get.
  return taskPrompt ? `${rendered}\n\n${taskPrompt}` : rendered;
}

/**
 * Creates the charter member `member` as a Paseo agent in the team workspace, with its brief as the first prompt. Returns
 * the agent id once the member is on the team's roster, so a task_send right after it finds it.
 */
export interface LaunchResult {
  agentId: string;
  label: string;
  provider: string;
  worktree?: WorktreeInfo;
  /** Set when the member was already on the roster but dead, and was brought back or replaced: what was done. */
  note?: string;
  /** A member on a connected host: its label, server id and directory there. */
  host?: string;
  serverId?: string;
  cwd?: string;
  /** The first task, when `task` was given: the member has it in its first prompt. */
  taskId?: string;
}

export async function launchMember(paseo: PaseoApi, deps: LaunchDeps, team: Team, input: LaunchInput, options: LaunchOptions = {}): Promise<LaunchResult> {
  const { task: taskText, taskFile, ...rest } = input;
  const message = taskFile ? readTextFile(taskFile, 'taskFile') : taskText?.trim();
  if (!message) return startMember(paseo, deps, team, rest, options);
  if (team.members.some(m => m.label === input.member)) throw new Error(`${input.member} is already on the team (agent ${team.members.find(m => m.label === input.member)!.agentId}): the first task rides in the launch of a new member only; give it work with task_send.`);
  // Created before the member exists, so its id is in the first prompt; a start that fails cancels it.
  const created = deps.tasks.openLaunchTask(team, input.member, message);
  try {
    return { ...(await startMember(paseo, deps, team, rest, options, created.text)), taskId: created.id };
  } catch (error) {
    deps.tasks.dropLaunchTask(team.id, created.id, `${input.member} did not start: ${(error as Error).message}`);
    throw error;
  }
}

async function startMember(paseo: PaseoApi, deps: LaunchDeps, team: Team, input: LaunchInput, options: LaunchOptions, taskPrompt?: string): Promise<LaunchResult> {
  const charter = team.charter;
  if (!charter) throw new Error('The team has no approved charter yet: call approve_team first.');
  const planned = charter.members.find(m => m.label === input.member);
  if (!planned) throw new Error(`Unknown team member "${input.member}". The charter ${charter.template} has: ${charter.members.map(m => m.label).join(', ')}.`);
  const running = team.members.find(m => m.label === planned.label);
  if (running) {
    // A roster entry whose agent is closed or errored is not "on the team": it is brought back, or replaced.
    const revived = await deps.health?.revive(paseo, team, planned.label);
    if (revived) return { agentId: revived.agentId, label: planned.label, provider: running.provider, note: revived.message };
    throw new Error(`${planned.label} is already on the team (agent ${running.agentId}); give it work with task_send.`);
  }
  if (planned.state === 'retired') throw new Error(`${planned.label} retired earlier${planned.resume?.branch ? ` (branch ${planned.resume.branch})` : ''}: bring it back with resume_member, which keeps its session and branch, or start a fresh agent on that branch with amend_team replace.`);

  const orchestrator = orchestratorMember(team);
  const hostName = input.host ?? planned.host;
  if (input.branch && (hostName || input.worktree === false || options.reuseWorktree)) {
    throw new Error(`branch needs ${planned.label} in its own worktree on this machine${hostName ? `, not on host ${hostName}` : ''}: drop ${hostName ? 'host' : 'worktree: false'}, or leave out branch.`);
  }
  if (hostName) return launchRemote(paseo, deps, team, planned, input, hostName, orchestrator?.provider, options, taskPrompt);
  // A member that has been launched before (a replacement of it failed and is tried again) keeps the model its previous agent ran on, and is not a new member.
  const kept = planned.kept;
  if (kept && !exactProvider(kept.provider)) throw new Error(`${planned.label} ran before, but the model it ran on is not recorded in full ("${kept.provider ?? ''}"): the plugin does not pick another. Amend ${planned.label} to the model it should run on, with the user's yes.`);
  const wanted = kept?.provider ?? memberProvider(planned, orchestrator?.provider);
  const provider = await withModel(paseo, options.defaultModel ? baseProvider(wanted) : wanted);
  if (!options.existing && !kept) assertAllowed(deps, provider, planned.label);

  let worktree: WorktreeInfo | undefined = options.reuseWorktree ?? (kept && !input.branch && planned.checkout && existsSync(planned.checkout.path) ? planned.checkout : undefined);
  if (!worktree && (input.branch || (input.worktree ?? planned.worktree))) {
    // The repository is part of what the user approved (the charter's `repo`): the team's own folder is only one for a team started in a repo.
    const source = worktreeSource(planned, charter, team.directory);
    const plan = await planWorktree({ directory: source, label: planned.label, teamName: team.name, ...(input.branch ? { continueBranch: input.branch } : {}) }, deps.git ?? runGit).catch(error => { throw explainWorktreeError(error, source, team.directory, planned.label); });
    worktree = await createMemberWorktree(paseo, plan, { teamId: team.id, teamName: team.name, label: planned.label, directory: source });
  }
  const prompt = firstPromptOf(team, planned.label, input, deps.store.teamFilePath(team.id), worktree, undefined, taskPrompt);

  deps.tasks.expectLaunch(team.id, planned.label);
  const workspace = paseo.workspaces.ref(worktree?.workspaceId ?? team.workspaceId);
  let agent;
  try {
    agent = await workspace.agents.create({
      config: { provider },
      title: memberName(planned, input),
      metadata: { team: teamMetaValue({ teamId: team.id, label: planned.label }) },
      prompt,
    });
  } catch (error) {
    if (worktree?.workspaceId && !options.reuseWorktree) await paseo.workspaces.archive(worktree.workspaceId).catch(() => undefined);
    throw error;
  }

  const sleep = deps.sleep ?? defaultSleep;
  const deadline = Date.now() + (deps.recordedWithinMs ?? 15_000);
  for (;;) {
    if (deps.store.get(team.id)?.members.some(m => m.agentId === agent.id)) break;
    if (Date.now() >= deadline) break;
    await sleep(100);
  }
  const refused = await startProblem(paseo, deps, agent.id);
  if (refused) {
    await paseo.agents.ref(agent.id).archive().catch(() => undefined);
    deps.store.update(team.id, current => {
      current.members = current.members.filter(m => m.agentId !== agent.id);
      if (current.charter) {
        markCharterMember(current.charter, planned.label, 'planned');
        recordStartFailure(current.charter, planned.label, refused, new Date().toISOString());
      }
    });
    if (worktree?.workspaceId && !options.reuseWorktree) await paseo.workspaces.archive(worktree.workspaceId).catch(() => undefined);
    throw new Error(await startError(paseo, planned.label, provider, refused));
  }
  if (planned.startFailure || kept) deps.store.update(team.id, current => { const member = current.charter?.members.find(m => m.label === planned.label); if (member) { delete member.startFailure; delete member.kept; } });
  return { agentId: agent.id, label: planned.label, provider, ...(worktree ? { worktree } : {}) };
}

/**
 * `launch_member` for a member on a connected host. The agent is created on that host without a prompt, followed,
 * recorded on the roster, and only then sent its first prompt: the team's rules and its brief, because the host's hooks do not
 * add the team's text and the host cannot read the team file. Every check that can refuse the member runs before anything is
 * created there: an unknown or offline host, a worktree, no directory, a provider the plugin cannot set up there.
 */
async function launchRemote(paseo: PaseoApi, deps: LaunchDeps, team: Team, planned: CharterMember, input: LaunchInput, hostName: string, orchestratorProvider: string | undefined, options: LaunchOptions, taskPrompt?: string): Promise<LaunchResult> {
  const { remote } = deps;
  if (!remote) throw new Error('This plugin has no support for connected hosts.');
  const wanted = input.worktree ?? planned.worktree;
  if (wanted) {
    throw new Error(`${planned.label} wants its own git worktree, which the plugin only makes and checks on this machine, not on host ${hostName}. Pass worktree: false to launch_member (the member then works in the directory you give on ${hostName}), or run it here.`);
  }
  const cwd = input.cwd ?? planned.cwd;
  if (!cwd) throw new Error(`${planned.label} runs on ${hostName}, so launch_member needs cwd: the directory on ${hostName} it works in (this machine's directories are not there).`);
  const host = await remote.hosts.resolve(paseo, hostName);
  if (host.serverId === (await remote.hosts.selfId(paseo))) throw new Error(`${hostName} is this machine's own daemon: leave host out to run ${planned.label} here.`);
  const api = await remote.hosts.apiFor(paseo, host.serverId);

  // A member launched before (its replacement failed and is tried again) keeps what its previous agent ran on here too.
  if (planned.kept && !exactProvider(planned.kept.provider)) throw new Error(`${planned.label} ran before, but the model it ran on is not recorded in full ("${planned.kept.provider ?? ''}"): the plugin does not pick another. Amend ${planned.label} to the model it should run on, with the user's yes.`);
  const provider = await withModel(api, planned.kept?.provider ?? memberProvider(planned, orchestratorProvider));
  if (!options.existing && !planned.kept) assertAllowed(deps, provider, planned.label);
  const meta: TeamMeta = { teamId: team.id, label: planned.label };
  const config = await remoteConfig(api, host.label, provider, team, meta);
  const roster = (agentId: string): RosterMember => ({
    label: planned.label, serverId: host.serverId, agentId, provider: baseProvider(provider), launchedAs: provider, host: host.label, cwd,
    role: planned.role, ...(planned.kind ? { roleKind: planned.kind } : {}), ...(planned.model ? { model: planned.model } : {}),
    addedAt: (deps.now?.() ?? new Date()).toISOString(),
  });

  let agent;
  try {
    agent = await api.agents.create({ config, cwd, title: memberName(planned, input), metadata: { 'agent-teams-remote': { project: team.id, label: planned.label, origin: team.serverId } } });
  } catch (error) {
    throw new Error(`${planned.label} could not be started on ${host.label}: ${(error as Error).message}`);
  }
  const member = roster(agent.id);
  const refused = await startProblem(api, deps, agent.id);
  if (refused) {
    await api.agents.ref(agent.id).archive().catch(() => undefined);
    throw new Error(await startError(api, planned.label, provider, refused, host.label));
  }
  try {
    await remote.watch(paseo, team, member);
  } catch (error) {
    await api.agents.ref(agent.id).archive().catch(() => undefined);
    throw error;
  }
  recordMember(deps.store, team.id, member);
  if (planned.kept) deps.store.update(team.id, current => { const m = current.charter?.members.find(c => c.label === planned.label); if (m) delete m.kept; });

  const prompt = [
    buildTeamPrompt({ meta: { ...meta, teamId: team.name }, team: deps.store.get(team.id), teamFile: deps.store.teamFilePath(team.id), templatesDir: (await deps.templatesDir?.()) ?? '', remoteHost: host.label }),
    firstPromptOf(team, planned.label, input, deps.store.teamFilePath(team.id), undefined, host.label, taskPrompt),
    'Reply with one line when you are ready; tasks follow as prompts.',
  ].join('\n\n');
  deps.tasks.expectLaunch(team.id, planned.label);
  try {
    await api.agents.ref(agent.id).send(prompt, { activeTurnBehavior: 'queue' });
  } catch (error) {
    remote.stop(agent.id);
    deps.store.update(team.id, current => { current.members = current.members.filter(m => m.agentId !== agent.id); });
    await api.agents.ref(agent.id).archive().catch(() => undefined);
    throw new Error(`${planned.label} started on ${host.label} but could not be sent its brief: ${(error as Error).message}`);
  }
  return { agentId: agent.id, label: planned.label, provider, host: host.label, serverId: host.serverId, cwd };
}

/**
 * The session config for a member on `host`: its team provider (Paseo's orchestration tools off there too, so the member cannot
 * start agents on that host) and the settings the permission policy needs, exactly as for a local member (setup.ts). Both change
 * the host's config or the session, and neither can be skipped: when the host refuses, the member is not started.
 */
async function remoteConfig(api: PaseoApi, host: string, provider: string, team: Team, meta: TeamMeta) {
  const teamProvider = toTeamProvider(provider);
  if (!teamProvider) throw new Error(`${meta.label}: provider ${provider} has no team provider, so it would keep Paseo's agent tools on ${host}.`);
  try {
    await ensureTeamProviders(api);
  } catch (error) {
    throw new Error(`agent-teams could not set up its team providers on ${host}: ${(error as Error).message}`);
  }
  try {
    const strict = needsStrictSetup(false, team.charter?.approval);
    const setup = approvalSetup(baseProvider(teamProvider) as PolicyProvider, { modeId: undefined, providerOptions: undefined }, strict);
    const toolPolicy = teamToolPolicy(baseProvider(teamProvider) as PolicyProvider, strict);
    return { provider: teamProvider, ...(setup.modeId ? { modeId: setup.modeId } : {}), providerOptions: setup.providerOptions, ...(toolPolicy ? { toolPolicy } : {}) };
  } catch (error) {
    throw new Error(`agent-teams did not start ${meta.label} on ${host}: ${(error as Error).message}`);
  }
}

/**
 * Watches a new agent for a few seconds: a model or provider that Paseo or the provider refuses shows as an agent that is
 * `closed` or in `error` (or with a last error) instead of one that starts its first turn. Returns why, or nothing when it runs.
 */
async function startProblem(api: PaseoApi, deps: LaunchDeps, agentId: string): Promise<string | undefined> {
  const sleep = deps.sleep ?? defaultSleep;
  const ref = api.agents.ref(agentId);
  const deadline = Date.now() + (deps.startCheckMs ?? 10_000);
  for (;;) {
    try {
      await ref.refresh();
    } catch (error) {
      return /not found|unknown agent|no such/i.test((error as Error).message) ? 'Paseo has no such agent after it was created' : undefined;
    }
    const status = ref.status;
    if (status === 'error' || status === 'closed' || ref.lastError) return ref.lastError ? String(ref.lastError) : `its agent is ${status}`;
    if (status === 'running' || status === 'idle' || Date.now() >= deadline) return undefined;
    await sleep(500);
  }
}

/** The message for a member that would not start: what Paseo said, which model, and which models that provider offers. */
async function startError(api: PaseoApi, label: string, provider: string, reason: string, host?: string): Promise<string> {
  const base = baseProvider(provider);
  let offered = '';
  try {
    const { models } = await api.providers.listModels(base as never);
    const ids = (models ?? []).filter(m => !m.legacy && m.isSelectable !== false).map(m => m.id).slice(0, 8);
    if (ids.length) offered = ` ${base} offers: ${ids.join(', ')}.`;
  } catch {
    // The list only helps the message.
  }
  return `${label} could not start${host ? ` on ${host}` : ''} with ${provider}: ${reason}. Nothing was left running.${offered} Fix the provider or model (the member's \`model\` in the charter, or the orchestrator's provider) and launch_member again.`;
}

/**
 * The user's yes to a brief the check found unrelated: after the orchestrator named the member to them, their latest message is a
 * yes, and that message has not confirmed one before. An unattended (spawned, eval) orchestrator has no user to ask.
 */
async function unrelatedConfirmed(paseo: PaseoApi, agent: { id: string; metadata?: unknown }, team: Team, member: string): Promise<{ ok: true; anchor?: string } | { ok: false; reason: string }> {
  if (team.orchestrator === undefined && readTeamMeta(agent.metadata as never)?.unattended) return { ok: true };
  const { orchestrator } = team;
  const boundary = orchestrator ? { seq: orchestrator.boundarySeq, anchorMessageId: orchestrator.requestAnchor?.messageId } : undefined;
  const confirmation = await confirmedByUser(paseo, agent.id, [member], boundary, undefined, team.briefConfirmedBy, {
    tool: `${LAUNCH_TOOL} with unrelated: true`,
    ask: `Tell the user in one line that the brief for ${member} is outside the project, and ask them to confirm it; then end your turn.`,
  });
  return confirmation.ok ? { ok: true, anchor: confirmation.anchor } : confirmation;
}

export function launchMemberTool(deps: LaunchDeps) {
  const identity = deps.identity ?? new Identity({ store: deps.store });
  return defineAgentTool({
    name: LAUNCH_TOOL,
    title: 'Start a team member',
    description: 'Orchestrator only. Starts a charter member as an agent in the team workspace: provider and model from the charter, its brief as the first prompt. A member with `worktree: yes` (or `worktree: true` here) works in its own git worktree on its own new branch; with `branch` it continues that existing branch instead (a pull request\'s head branch, fetched from origin when it is not local; never the default branch). With `host` (or the charter\'s `host:`) the member runs on a connected Paseo host instead, in `cwd` there: no worktree, no pane, and it answers a task with its final message. Give its first task as `task`: it is in the first prompt with its task id, so the member starts at once (without it, give it work with task_send). `brief` adds to the charter\'s brief, and must relate to the project or the team: a brief that shares no meaningful word with them is refused (ask the user; after their yes, unrelated: true launches it: the plugin checks the yes).',
    input: z.object({
      member: z.string().min(1).describe('A member id from the charter (coder-1)'),
      brief: z.string().optional().describe('What this member should know beyond the charter'),
      briefFile: z.string().optional().describe('Instead of brief; for more than a few lines'),
      task: z.string().optional().describe('The member\'s first task, as task_send would send it. It rides in the first prompt with its task id, so the member starts on it at once and answers it with task_update; the result has its taskId'),
      taskFile: z.string().optional().describe('Instead of task; for more than a few lines'),
      worktree: z.boolean().optional().describe('Give the member its own git worktree and branch (default: what the charter says)'),
      branch: z.string().optional().describe('Continue this existing branch in the member\'s worktree instead of a new one, e.g. the head branch of an open pull request. Implies worktree'),
      host: z.string().optional().describe('A connected Paseo host to run the member on (its label or server id; default: the charter\'s host, else this machine). No pane, no worktree; see the charter'),
      cwd: z.string().optional().describe('With host: the directory on that host the member works in'),
      unrelated: z.boolean().optional().describe('After the user confirmed in the conversation: launch with a brief the plugin finds unrelated to the project and the team. The plugin checks their yes'),
    }),
    execute: async (input, { agent, paseo }) => {
      const caller = await orchestratorCaller(identity, LAUNCH_TOOL, { agent, paseo });
      if (failed(caller)) return caller;
      const team = caller.team;
      try {
        const { unrelated, ...launch } = input;
        const given = [launch.briefFile ? readTextFile(launch.briefFile, 'briefFile') : launch.brief, launch.taskFile ? readTextFile(launch.taskFile, 'taskFile') : launch.task].filter(Boolean).join('\n\n');
        const check = given.trim() ? checkBrief(given, teamText(team, readRequest(deps.store, team.id)?.task)) : undefined;
        let confirmedBy: string | undefined;
        if (check && !check.related) {
          if (!unrelated) {
            return { isError: true, text: `Not launched: the brief for ${launch.member} does not look like it belongs to this team: ${check.reason}. If it was meant for another session, drop it. If the project's goals are missing, record them with ${PROJECT_TOOL} (${deps.store.projectFilePath(team.id)}) and try again. If the team really should go in this direction, tell the user in one line that the brief for ${launch.member} is outside the project and ask them to confirm, end your turn, and after their yes call ${LAUNCH_TOOL} again with unrelated: true.` };
          }
          const confirmation = await unrelatedConfirmed(paseo, agent, team, launch.member);
          if (!confirmation.ok) return { isError: true, text: `Not launched: unrelated: true needs the user's yes. ${confirmation.reason}` };
          confirmedBy = confirmation.anchor;
        }
        const launched = await launchMember(paseo, deps, team, launch);
        // The yes is spent only once the member started: a launch that failed can be retried on the same yes.
        if (confirmedBy) deps.store.update(team.id, current => { current.briefConfirmedBy = confirmedBy; });
        return { text: JSON.stringify(launched) };
      } catch (error) {
        return { isError: true, text: (error as Error).message };
      }
    },
  });
}
