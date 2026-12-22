// `reset_member`: a member that finished a goal starts its next, unrelated one in a fresh session (G18). The orchestrator calls it before it
// sends the work. It is Health's replacement of a member (same label, model, worktree and branch; the #145 resume note as the first prompt),
// with the checks that make it safe to do quietly: no open task, nothing unpushed, and not for work of the goal the member just did.
import { defineAgentTool } from '@getpaseo/plugin/server';
import { z } from 'zod';
import { isRemote, type Team } from '../model';
import { messageText, teamMeta, type Task } from '../protocol';
import { ORCHESTRATOR_LABEL } from '../shared';
import type { PaseoApi } from '@getpaseo/client';
import type { ReplaceOrigin } from './health';
import { failed, Identity, orchestratorCaller } from './identity';
import { RESET_TOOL } from './prompt';
import type { TeamStore } from './store';

/** A goal id as the orchestrator writes it in a task ("G11: ...", "goals/G11.md"). */
const GOAL_ID = /\bG\d{1,4}\b/g;

/** The goals the member's latest task names: its last goal. A task that names none leaves the member with no last goal. */
export function lastGoals(tasks: readonly Task[], label: string): string[] {
  const received = tasks.filter(task => teamMeta(task)?.to === label).sort((a, b) => Date.parse(teamMeta(b)?.createdAt ?? '') - Date.parse(teamMeta(a)?.createdAt ?? ''));
  const latest = received[0];
  return latest ? [...new Set(messageText(latest.history?.[0]).match(GOAL_ID) ?? [])] : [];
}

export interface ResetFacts {
  label: string;
  /** Tasks the member received, ever: none, and there is nothing to reset. */
  received: number;
  openTasks: string[];
  /** What keeps its worktree from being closed over (uncommitted, unpushed), from the same check as retire. */
  blocker?: string;
  /** The goals its latest task names. */
  lastGoals: string[];
  /** The goal the new work belongs to: the same goal, an attached goal's directive or a follow-up all carry the goal's id. */
  goal?: string;
}

export type ResetDecision = { reset: true } | { reset: false; reason: string };

/** Whether the member starts the new work in a fresh session. The refusals come first: they are about the member's state, not the work. */
export function resetDecision(facts: ResetFacts): ResetDecision {
  const keep = (reason: string): ResetDecision => ({ reset: false, reason });
  if (facts.openTasks.length) return keep(`${facts.label} still holds open tasks (${facts.openTasks.join(', ')}): finish or cancel them first`);
  if (facts.blocker) return keep(`${facts.label}'s worktree is not safe to start over from: ${facts.blocker}`);
  if (!facts.received) return keep(`${facts.label} has no earlier work: nothing to reset, send the task`);
  if (facts.goal && facts.lastGoals.includes(facts.goal)) return keep(`the new work is ${facts.goal}, the goal ${facts.label} just worked on: it keeps its conversation, send the task`);
  return { reset: true };
}

export interface ResetDeps {
  /** Health.replaceNow: a fresh agent for the member, on its worktree and branch, started on what it ran on, with the resume note. */
  replace: (paseo: PaseoApi, team: Team, label: string, why: string, origin: ReplaceOrigin) => Promise<{ agentId: string; message: string }>;
  tasks: { openTasksOf(teamId: string, label: string): Array<{ id: string }>; store: { list(teamId: string): Task[] } };
  blocker: (team: Team, label: string) => Promise<string | undefined>;
}

export function resetMemberTool(store: TeamStore, deps: ResetDeps, identity: Identity = new Identity({ store })) {
  return defineAgentTool({
    name: RESET_TOOL,
    title: 'Start a member over for unrelated work',
    description: 'Orchestrator only. Before sending a member work of a different goal than its last: gives the same member (label, model, worktree, branch) a fresh agent session whose first prompt is a short note of what it did, its branch and the open follow-ups. Refuses, and changes nothing, when the member has an open task, an unpushed worktree, no earlier work, or when `goal` is the goal it just worked on. Then send the work with task_send.',
    input: z.object({
      member: z.string().min(1).describe('The member to start over (coder-1)'),
      goal: z.string().optional().describe('The goal id the new work belongs to (G12); an attached goal or a follow-up of the member\'s last goal is that goal\'s id'),
    }),
    execute: async ({ member, goal }, context) => {
      const caller = await orchestratorCaller(identity, RESET_TOOL, context);
      if (failed(caller)) return caller;
      try {
        const team = caller.team;
        if (member === ORCHESTRATOR_LABEL) return { isError: true, text: 'The orchestrator is not reset.' };
        const tasks = deps.tasks.store.list(team.id);
        const entry = team.members.find(m => m.label === member);
        const remote = entry ? isRemote(team, entry) : false;
        const decision = resetDecision({
          label: member,
          received: tasks.filter(task => teamMeta(task)?.to === member).length,
          openTasks: deps.tasks.openTasksOf(team.id, member).map(task => task.id),
          blocker: remote ? 'it runs on another host, where the plugin cannot start a new session' : await deps.blocker(team, member),
          lastGoals: lastGoals(tasks, member),
          ...(goal ? { goal: goal.toUpperCase() } : {}),
        });
        if (!decision.reset) return { text: JSON.stringify({ member, reset: false, reason: decision.reason }) };
        const done = await deps.replace(context.paseo, team, member, goal ? `reset for ${goal.toUpperCase()}` : 'reset for new work', 'reset');
        return { text: JSON.stringify({ member, reset: true, message: done.message }) };
      } catch (error) {
        return { isError: true, text: (error as Error).message };
      }
    },
  });
}
