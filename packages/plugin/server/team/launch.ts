// launch_member: the orchestrator starts a charter member as a Paseo agent in the team workspace (design 6.1 step 3).
// The plugin's hooks do the rest, as for any agent created there: the member joins on its team provider, is recorded,
// and gets its pane (opencode only).
import type { PaseoApi } from '@getpaseo/client';
import { defineAgentTool } from '@getpaseo/plugin/server';
import { z } from 'zod';
import { ORCHESTRATOR_LABEL, readTextFile } from '../shared';
import { type AgentProvider, type CharterMember, destinationsBrief, type Team, WORKERS_DONT_ORCHESTRATE, type WorktreeInfo } from '../projects';
import type { TaskService } from '../tasks';
import { createMemberWorktree, planWorktree, type Git, runGit } from '../worktrees';
import { readTeamMeta, teamMetaValue } from './meta';
import { LAUNCH_TOOL } from './prompt';
import { baseProvider } from './providers';
import type { TeamStore } from './store';

/** What a member runs on when neither its charter entry nor the team names a model: a capable, cheaper model than the orchestrator's. */
export const DEFAULT_WORKER_MODEL: Partial<Record<AgentProvider, string>> = {
  opencode: 'anthropic/claude-sonnet-5-5',
  claude: 'claude-sonnet-5-5',
};

const isProvider = (value: string): value is AgentProvider => value === 'claude' || value === 'opencode' || value === 'codex';

/** The Paseo provider string for a member: `<provider>[/<model>]`. The provider is the charter member's, else the orchestrator's. */
export function memberProvider(member: CharterMember, orchestratorProvider: string | undefined): string {
  const base = orchestratorProvider ? baseProvider(orchestratorProvider) : 'opencode';
  const agent: AgentProvider = member.agent ?? (isProvider(base) ? base : 'opencode');
  const model = member.model ?? DEFAULT_WORKER_MODEL[agent];
  return model ? `${agent}/${model}` : agent;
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
}

export interface LaunchDeps {
  store: TeamStore;
  tasks: TaskService;
  git?: Git;
  /** How long to wait for the member to be recorded on the team after it is created. */
  recordedWithinMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

/** The first prompt of a member: who it is, the charter's brief for it, and the orchestrator's additions, with the placeholders filled in. */
export function firstPromptOf(team: Team, memberId: string, input: Pick<LaunchInput, 'brief' | 'briefFile'>, teamFile: string, worktree?: WorktreeInfo): string {
  const member = team.charter!.members.find(m => m.id === memberId)!;
  const given = input.briefFile ? readTextFile(input.briefFile, 'briefFile') : input.brief?.trim();
  const destinations = member.kind === 'communicator' ? destinationsBrief(team.charter!.destinations) : undefined;
  const text = [
    `You are {{label}} on {{projectName}}: {{role}}. Read {{teamFile}} first. ${WORKERS_DONT_ORCHESTRATE}`,
    worktree ? `You work in your own git worktree ${worktree.path} on the branch ${worktree.branch}; stay in it. Commit your work and push the branch before you report a task done (and open a pull request when the repository is on GitHub): your worktree is only closed once everything is pushed.` : undefined,
    member.context,
    given,
    destinations,
  ].filter(Boolean).join('\n\n');
  return render(text, { label: memberId, projectName: team.name, role: member.role, teamFile });
}

/**
 * Creates the charter member `member` as a Paseo agent in the team workspace, with its brief as the first prompt. Returns
 * the agent id once the member is on the team's roster, so a task_send right after it finds it.
 */
export async function launchMember(paseo: PaseoApi, deps: LaunchDeps, team: Team, input: LaunchInput): Promise<{ agentId: string; label: string; provider: string; worktree?: WorktreeInfo }> {
  const charter = team.charter;
  if (!charter) throw new Error('The team has no approved charter yet: call approve_team first.');
  const planned = charter.members.find(m => m.id === input.member);
  if (!planned) throw new Error(`Unknown team member "${input.member}". The charter ${charter.template} has: ${charter.members.map(m => m.id).join(', ')}.`);
  const running = team.members.find(m => m.label === planned.id);
  if (running) throw new Error(`${planned.id} is already on the team (agent ${running.agentId}); give it work with task_send.`);
  if (planned.state === 'retired') throw new Error(`${planned.id} retired earlier${planned.resume?.branch ? ` (branch ${planned.resume.branch})` : ''}: bring it back with resume_member, which keeps its session and branch.`);

  const orchestrator = team.members.find(m => m.label === ORCHESTRATOR_LABEL);
  const provider = await withModel(paseo, memberProvider(planned, orchestrator?.provider));

  const worktree = (input.worktree ?? planned.worktree)
    ? await createMemberWorktree(paseo, await planWorktree({ directory: team.directory, label: planned.id, project: team.name }, deps.git ?? runGit), { project: team.name, label: planned.id, directory: team.directory })
    : undefined;
  const prompt = firstPromptOf(team, planned.id, input, deps.store.teamFilePath(team.id), worktree);

  deps.tasks.expectLaunch(team.id, planned.id);
  const workspace = paseo.workspaces.ref(worktree?.workspaceId ?? team.workspaceId);
  let agent;
  try {
    agent = await workspace.agents.create({
      config: { provider },
      title: planned.id,
      metadata: { team: teamMetaValue({ project: team.name, label: planned.id }) },
      prompt,
    });
  } catch (error) {
    if (worktree?.workspaceId) await paseo.workspaces.archive(worktree.workspaceId).catch(() => undefined);
    throw error;
  }

  const sleep = deps.sleep ?? (ms => new Promise<void>(resolve => setTimeout(resolve, ms)));
  const deadline = Date.now() + (deps.recordedWithinMs ?? 15_000);
  for (;;) {
    if (deps.store.get(team.id)?.members.some(m => m.agentId === agent.id)) break;
    if (Date.now() >= deadline) break;
    await sleep(100);
  }
  return { agentId: agent.id, label: planned.id, provider, ...(worktree ? { worktree } : {}) };
}

export function launchMemberTool(deps: LaunchDeps) {
  return defineAgentTool({
    name: LAUNCH_TOOL,
    title: 'Start a team member',
    description: 'Orchestrator only. Starts a charter member as an agent in the team workspace: provider and model from the charter, its brief as the first prompt. A member with `worktree: yes` (or `worktree: true` here) works in its own git worktree on its own branch. Then give it work with task_send. `brief` adds to the charter\'s brief.',
    input: z.object({
      member: z.string().min(1).describe('A member id from the charter (coder-1)'),
      brief: z.string().optional().describe('What this member should know beyond the charter'),
      briefFile: z.string().optional().describe('Instead of brief; for more than a few lines'),
      worktree: z.boolean().optional().describe('Give the member its own git worktree and branch (default: what the charter says)'),
    }),
    execute: async (input, { agent, paseo }) => {
      const meta = readTeamMeta(agent.metadata);
      if (!meta || meta.label !== ORCHESTRATOR_LABEL) return { isError: true, text: `Only the orchestrator can call ${LAUNCH_TOOL}.` };
      const team = deps.store.get(deps.store.idOf(meta.project));
      if (!team) return { isError: true, text: `Team ${meta.project} is not recorded yet; try again in a moment.` };
      try {
        return { text: JSON.stringify(await launchMember(paseo, deps, team, input)) };
      } catch (error) {
        return { isError: true, text: (error as Error).message };
      }
    },
  });
}
