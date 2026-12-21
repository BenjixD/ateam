// team_state: the orchestrator reads the team's durable state (members, tasks, worktrees, branches, PRs, activity, decisions, merge
// order, follow-ups) and records what only it knows. Answers in a few lines, so it can be called at every turn and after a compaction.
import { defineAgentTool } from '@getpaseo/plugin/server';
import { z } from 'zod';
import { failed, Identity, orchestratorCaller } from './identity';
import type { TeamStore } from './store';
import { TEAM_STATE_TOOL, type TeamNotes, type TeamState } from './teamState';

export function teamStateTool(store: TeamStore, state: TeamState, notes: TeamNotes, identity: Identity = new Identity({ store })) {
  return defineAgentTool({
    name: TEAM_STATE_TOOL,
    title: 'Team state',
    description: 'Orchestrator only. The team\'s state kept by the plugin: per member its agent status, task and state, worktree, branch, PR and last activity; the decisions waiting on the user, a count of the team\'s own notes (notes: true lists them), the merge order and the follow-ups. Read it instead of git or your memory, at the start of a turn and after a compaction or restart. With no input it only reads. To record what only you know pass any of: decisions {add, resolve}, mergeOrder, followUps {add: [{text, for?}], done}, member {label, pr, keepOpen, note}. keepOpen stops a member that retires when done from retiring (retire_member still retires it).',
    input: z.object({
      notes: z.boolean().optional().describe('true: also list the team\'s own notes (the decisions that do not wait on the user). Without it only their count is shown: write notes as things happen, read them only when asked'),
      decisions: z.object({ add: z.array(z.union([z.string(), z.object({ text: z.string(), needsUser: z.boolean().optional().describe('true only for a decision that waits on the user\'s answer: it is then in their "Needs you"') })])).optional(), resolve: z.array(z.string()).optional().describe('Ids (D1) or texts') }).optional(),
      mergeOrder: z.array(z.string()).optional().describe('PRs or branches, first to merge first; replaces the list'),
      followUps: z.object({
        add: z.array(z.object({ text: z.string(), for: z.string().optional().describe('A member that is likely to get it: it will not retire until it is done. "user": it waits on the user\'s answer or action, and is then in their "Needs you"; without it a follow-up is the team\'s own record') })).optional(),
        done: z.array(z.string()).optional().describe('Ids (F2) or texts'),
      }).optional(),
      member: z.object({
        label: z.string(),
        pr: z.string().nullable().optional().describe('A PR URL; null clears it'),
        keepOpen: z.boolean().optional(),
        note: z.string().nullable().optional().describe('A line shown with the member; null clears it'),
      }).optional(),
    }),
    execute: async (input, context) => {
      const caller = await orchestratorCaller(identity, TEAM_STATE_TOOL, context);
      if (failed(caller)) return caller;
      const { team } = caller;
      try {
        const did = notes.apply(team.id, input, label => team.members.some(m => m.label === label) || Boolean(team.charter?.members.some(m => m.label === label)));
        if (did.length) state.touch(context.paseo, team.id);
        // The description is frozen (a running opencode server has bound it): what a write answers is told here, in the result, and in the README.
        if (did.length && input.notes !== true) return { text: `Recorded: ${did.join(', ')}. (The state is not echoed: call team_state with no input to read it.)` };
        const snapshot = await state.snapshot(context.paseo, team);
        return { text: `${did.length ? `Recorded: ${did.join(', ')}.\n\n` : ''}${state.render(snapshot, Date.now(), { notes: input.notes === true })}` };
      } catch (error) {
        return { isError: true, text: (error as Error).message };
      }
    },
  });
}
