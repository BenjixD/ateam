// The task tools every team member gets (design 6.2), and the Agent Card tool for the orchestrator. The caller is the
// agent that makes the call (`execute`'s `agent`), never an argument.
import { defineAgentTool } from '@getpaseo/plugin/server';
import type { AgentToolContext, AgentToolDefinition } from '@getpaseo/plugin/server';
import { z } from 'zod';
import { MAX_WAIT_SECONDS, UPDATE_STATES } from '../protocol';
import { ORCHESTRATOR_LABEL } from '../shared';
import type { TaskService } from '../tasks';
import { RESULT_HARD_MAX } from '../tasks/notices';
import { listView } from '../tasks/views';
import type { Caller } from '../tasks/types';

/** Messages task_get returns unless historyLength says otherwise: the whole history is re-read on every turn of the caller. */
const TASK_GET_HISTORY = 2;

export const TASK_TOOL_NAMES = ['task_send', 'task_get', 'task_list', 'task_update', 'task_reply', 'task_cancel', 'task_wait'] as const;
export const AGENT_CARD_TOOL = 'agent_card';

const member = z.union([z.string(), z.array(z.string())]);
const taskId = z.string();

const json = (value: unknown) => ({ text: JSON.stringify(value) });

/**
 * What waits for the orchestrator (the user's own session is never sent a prompt for it), added to the result of any task tool
 * that returns an object: permission prompts members wait for, task updates, members the user steered. task_wait puts it in `notes`.
 */
function withNotices(service: TaskService, caller: Caller, result: unknown): unknown {
  if (caller.label !== ORCHESTRATOR_LABEL || typeof result !== 'object' || result === null || Array.isArray(result) || 'notes' in result) return result;
  const notices = service.drainNotes(caller);
  return notices.length ? { ...result, notices } : result;
}

/** Runs `run` as the calling agent's member, found from what the team recorded about the agent; errors become tool errors the model can read. */
function guarded<Input>(service: TaskService, run: (caller: Caller, input: Input, context: AgentToolContext) => unknown | Promise<unknown>) {
  return async (input: Input, context: AgentToolContext) => {
    try {
      const caller = await service.caller(context.paseo, context.agent);
      return json(withNotices(service, caller, await run(caller, input, context)));
    } catch (error) {
      return { isError: true as const, text: (error as Error).message };
    }
  };
}

export function taskTools(service: TaskService): AgentToolDefinition[] {
  return [
    defineAgentTool({
      name: 'task_send',
      title: 'Send tasks',
      description: 'Gives work to members as tasks. A worker sends only to the orchestrator, its reviewer, checked members and declared pairs. Same text for all: `to` and `message` (or messageFile); else `messages`. Returns [{ taskId, to, error?, warning? }]. The assignee gets the task as a queued prompt and answers with task_update.',
      input: z.object({
        to: member.optional().describe('Label(s), may include "orchestrator"; not yourself.'),
        message: z.string().optional().describe('Say what done looks like.'),
        messageFile: z.string().optional().describe('Instead of message; for more than a few lines.'),
        messages: z.array(z.object({ to: member, message: z.string() })).optional().describe('One { to, message } per recipient.'),
      }),
      execute: guarded(service, (caller, input, { paseo }) => service.sendMany(paseo, caller, input)),
    }),
    defineAgentTool({
      name: 'task_get',
      title: 'Read a task',
      description: 'Reads a task: state, history, artifacts.',
      input: z.object({ taskId, historyLength: z.number().int().min(0).optional().describe(`Last N messages. Default ${TASK_GET_HISTORY}.`) }),
      execute: guarded(service, (caller, input) => service.get(caller, { historyLength: TASK_GET_HISTORY, ...input })),
    }),
    defineAgentTool({
      name: 'task_list',
      title: 'List tasks',
      description: 'Lists tasks, newest first (orchestrator: all; others: theirs). Returns { tasks, nextPageToken }; pass it as pageToken.',
      input: z.object({
        state: z.string().optional().describe('e.g. working, completed.'),
        from: z.string().optional().describe('Sent by this member.'),
        to: z.string().optional().describe('Assigned to this member.'),
        pageToken: z.string().optional(),
      }),
      execute: guarded(service, (caller, input) => listView(service.list(caller, { historyLength: 1, ...input }))),
    }),
    defineAgentTool({
      name: 'task_update',
      title: 'Update your task',
      // Do not change a tool's name, description or input lightly: a running opencode server keeps the definition it first
      // bound and refuses a different one while any session uses it, so members cannot be opened until opencode restarts
      // (test/team/toolDefinitions.test.ts). The 200-character limit is enforced below instead.
      description: 'Assignee only. Sets your task\'s state, message or artifacts. input-required, auth-required, completed, failed and rejected need a message (question, one-sentence result or reason); then end your turn.',
      input: z.object({
        taskId,
        state: z.enum(UPDATE_STATES as [string, ...string[]]).optional(),
        message: z.string().optional().describe('Question, result or reason.'),
        artifacts: z.array(z.object({ name: z.string(), text: z.string().optional(), url: z.string().optional() })).optional().describe('e.g. a branch or file paths.'),
      }),
      execute: guarded(service, (caller, input, { paseo }) => {
        if (input.state === 'completed' && input.message && input.message.length > RESULT_HARD_MAX) {
          throw new Error(`the result is ${input.message.length} characters: keep message to one sentence (what was done, the PR or commit) and put detail in a file under the team folder or in an artifact.`);
        }
        return service.update(paseo, caller, input);
      }),
    }),
    defineAgentTool({
      name: 'task_reply',
      title: 'Reply on a task',
      description: 'Sender or orchestrator. Adds a message (answer or new instructions) to an open task.',
      input: z.object({ taskId, message: z.string() }),
      execute: guarded(service, (caller, input, { paseo }) => service.reply(paseo, caller, input)),
    }),
    defineAgentTool({
      name: 'task_cancel',
      title: 'Cancel a task',
      description: 'Sender or orchestrator. Cancels an open task.',
      input: z.object({ taskId, reason: z.string().optional().describe('Told to the assignee.') }),
      execute: guarded(service, (caller, input, { paseo }) => service.cancel(paseo, caller, input)),
    }),
    defineAgentTool({
      name: 'task_wait',
      // "news" is the old word for task updates (docs/glossary.md), kept here: a member tool's definition is bound by a running
      // opencode server, and changing it needs an opencode restart (toolDefinitions.test.ts).
      title: 'Wait for task news',
      description: `Waits up to ${MAX_WAIT_SECONDS} s for news on your open tasks (orchestrator: all); returns when one changes or on timeout. Returns { changed: [{ id, from, to, state, lastMessage, artifacts }], timedOut?, cursor }; pass the cursor to the next call.`,
      input: z.object({
        taskIds: z.array(z.string()).optional().describe('Default: all open.'),
        returnWhen: z.enum(['any', 'all']).optional().describe('Default "any": first change; "all": every task finished or needs input.'),
        timeoutSeconds: z.number().min(0).max(MAX_WAIT_SECONDS).optional().describe('Default 50.'),
        cursor: z.string().optional().describe('From the last call.'),
      }),
      execute: guarded(service, (caller, input, { signal }) => service.wait(caller, input, signal)),
    }),
  ];
}

/** The Agent Card tool, for the orchestrator: A2A cards built from the charter and the Paseo agents. */
export function agentCardTool(service: TaskService): AgentToolDefinition {
  return defineAgentTool({
    name: AGENT_CARD_TOOL,
    title: 'Agent Cards',
    description: 'Orchestrator only. The A2A Agent Card of one member, or of every member (name, role, skills, where to reach it).',
    input: z.object({ label: z.string().optional().describe('A member label. Default: all.') }),
    execute: guarded(service, (caller, input) => {
      if (caller.label !== ORCHESTRATOR_LABEL) throw new Error('Only the orchestrator can read Agent Cards.');
      return service.agentCards(caller, input.label);
    }),
  });
}
