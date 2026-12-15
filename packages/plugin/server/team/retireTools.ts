// The tools the plugin gives the orchestrator for retiring, resuming and ending (design 6.4), and the RPC the CLI ends a team with.
import { defineRpc } from '@getpaseo/plugin';
import { type AgentToolContext, defineAgentTool } from '@getpaseo/plugin/server';
import { z } from 'zod';
import { ORCHESTRATOR_LABEL } from '../shared';
import { readTeamMeta } from './meta';
import { END_TOOL, RESUME_TOOL, RETIRE_TOOL } from './prompt';
import type { Retirer } from './retire';
import type { TeamStore } from './store';

/** How long `end_team` waits before archiving the workspace the orchestrator itself runs in, so its answer is delivered first. */
export const END_ARCHIVE_DELAY_MS = 3_000;

/** `agent-teams team end`: the CLI asks the plugin in the daemon, which holds the team's state, to end a team. */
export const endTeamRpc = defineRpc({
  name: 'team.end',
  input: z.object({ project: z.string().min(1) }),
  output: z.object({
    closed: z.array(z.string()),
    kept: z.array(z.object({ label: z.string(), reason: z.string() })),
    worktreesKept: z.array(z.object({ label: z.string(), reason: z.string().optional() })),
    workspaceArchived: z.boolean(),
  }),
});

type Failure = { isError: true; text: string };

/** The orchestrator's team, or why the caller may not use these tools. */
function orchestratorTeam(store: TeamStore, tool: string, context: AgentToolContext): { teamId: string; project: string } | Failure {
  const meta = readTeamMeta(context.agent.metadata);
  if (!meta || meta.label !== ORCHESTRATOR_LABEL) return { isError: true, text: `Only the orchestrator can call ${tool}.` };
  const teamId = store.idOf(meta.project);
  if (!store.get(teamId)) return { isError: true, text: `Team ${meta.project} is not recorded yet; try again in a moment.` };
  return { teamId, project: meta.project };
}

const failed = (found: object): found is Failure => 'isError' in found;

export function retireMemberTool(store: TeamStore, retirer: Retirer) {
  return defineAgentTool({
    name: RETIRE_TOOL,
    title: 'Retire a team member',
    description: 'Orchestrator only. Closes a member that is done: its worktree must be clean and pushed (the answer says what is not), then its pane is closed, its agent archived, its worktree removed and it is marked retired on the charter. Bring it back later with resume_member. A member holding open tasks stays unless `cancelOpenTasks` is true.',
    input: z.object({
      member: z.string().min(1).describe('The member to retire (coder-1)'),
      cancelOpenTasks: z.boolean().optional().describe('Cancel the tasks it still holds (their senders are told) instead of keeping it open'),
    }),
    execute: async ({ member, cancelOpenTasks }, context) => {
      const team = orchestratorTeam(store, RETIRE_TOOL, context);
      if (failed(team)) return team;
      try {
        const outcome = await retirer.retire(context.paseo, team.teamId, member, { cause: 'requested', ...(cancelOpenTasks ? { cancelOpenTasks } : {}) });
        return outcome.retired ? { text: JSON.stringify(outcome) } : { isError: true, text: outcome.message };
      } catch (error) {
        return { isError: true, text: (error as Error).message };
      }
    },
  });
}

export function resumeMemberTool(store: TeamStore, retirer: Retirer) {
  return defineAgentTool({
    name: RESUME_TOOL,
    title: 'Bring a retired member back',
    description: 'Orchestrator only. Brings a retired charter member back: its agent is unarchived with its whole conversation (any provider), its worktree is made again on its own branch if it was removed, its pane reopens (opencode), and it is told why it is back. Tasks it still held are handed back to it. Then give it work with task_send.',
    input: z.object({
      member: z.string().min(1).describe('The retired member (coder-1)'),
      reason: z.string().optional().describe('Why it is back, in one sentence: the member is told'),
    }),
    execute: async ({ member, reason }, context) => {
      const team = orchestratorTeam(store, RESUME_TOOL, context);
      if (failed(team)) return team;
      try {
        return { text: JSON.stringify(await retirer.resume(context.paseo, team.teamId, member, reason)) };
      } catch (error) {
        return { isError: true, text: (error as Error).message };
      }
    },
  });
}

export function endTeamTool(store: TeamStore, retirer: Retirer, archiveDelayMs: number = END_ARCHIVE_DELAY_MS) {
  return defineAgentTool({
    name: END_TOOL,
    title: 'End the team',
    description: 'Orchestrator only; only when the user asked to end the team. Retires every member under the same checks as retire_member (their open tasks are canceled), reports what could not be closed and why, and, when everyone closed, archives the team workspace, which closes your own session a few seconds later. If some members stay, nothing else is archived: fix what the answer lists and call it again.',
    input: z.object({}),
    execute: async (_input, context) => {
      const team = orchestratorTeam(store, END_TOOL, context);
      if (failed(team)) return team;
      try {
        const outcome = await retirer.endTeam(context.paseo, team.teamId, { archiveAfterMs: archiveDelayMs });
        return { text: JSON.stringify(outcome) };
      } catch (error) {
        return { isError: true, text: (error as Error).message };
      }
    },
  });
}
