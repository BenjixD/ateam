// The prompts the plugin queues for a member about its tasks. The task text rides in them, so the member needs no
// task_list to start work. How to answer (task_update, the one-sentence result) is in the member's standing prompt
// (`memberPrompt`), not repeated in every notice; the `[task ...]` prefix is what tells a notice from the user's words.
import { isInterruptedState, isTerminalState, messageText, type Task, teamMeta, toTaskStateName } from '../protocol';
import { ORCHESTRATOR_LABEL } from '../shared';
import { firstLine } from '../shared/text';
import { compactTask } from './views';

/** A completion notice for the orchestrator is one line; `task_get` has the whole message. */
const COMPLETION_LINE_MAX = 160;
/** `task_update` refuses a longer `completed` message. */
export const RESULT_HARD_MAX = 600;
const OTHER_LINE_MAX = 400;
const ARTIFACT_VALUE_MAX = 80;

function artifactLine(task: Task): string {
  const artifacts = compactTask(task).artifacts;
  const value = (v: string) => (v.length > ARTIFACT_VALUE_MAX ? `${v.slice(0, ARTIFACT_VALUE_MAX - 1)}…` : v);
  return artifacts.length ? ` · artifacts: ${artifacts.map(a => (a.value ? `${a.name} = ${value(a.value)}` : a.name)).join('; ')}` : '';
}

/** The plugin's hold on a task whose member could not be replaced says this (`Health.giveUp`); the reply that frees it reaches a member that has never seen the task. */
export const HELD_PHRASE = 'could not be replaced';

/**
 * Added to the brief of a task the orchestrator gives a member of an always-on team (`report`): the plugin heals a member that shows no sign of life for
 * the `hungAfterMinutes` setting (20 by default) with such a task open, and cannot see the member's own shell or Slack calls, so every member is told to report.
 */
export const PROGRESS_RULE = 'Acknowledge this task at once with a task_update (state working, one line). During long work (a sweep, a review, a build) send a progress task_update (one line: what is done, what is left) at least every 10 minutes: a member with no plugin tool call for 20 minutes or more (the team setting hungAfterMinutes, never below 20) is reloaded and sent this task again.';

/** Whether the prompt for `label` carries the progress rule for this task (`report`: an always-on team): the brief goes out, as at first, in a replay or when a hold is lifted. */
export function carriesRule(label: string, task: Task, whole: boolean, report: boolean): boolean {
  const meta = teamMeta(task);
  if (!report || label !== meta.to || meta.from !== ORCHESTRATOR_LABEL || task.status.state === 'TASK_STATE_CANCELED') return false;
  const history = task.history ?? [];
  const held = history.slice(0, -1).some(message => messageText(message).includes(HELD_PHRASE));
  return history.length <= 1 || whole || held;
}

/** What one task means for `label`, as a short block of text: its newest message, who wrote it and what to do. `whole`: the member has not seen the task (a new agent), so the brief comes first. */
function noticeFor(label: string, task: Task, whole: boolean, report: boolean): string {
  const meta = teamMeta(task);
  const last = task.history?.length ? task.history[task.history.length - 1] : undefined;
  const text = messageText(last ?? task.status.message);
  const state = task.status.state;
  const stateName = toTaskStateName(state);

  if (label === meta.to) {
    if (state === 'TASK_STATE_CANCELED') return `[task ${task.id} canceled by ${meta.from}]${text ? ` ${text}` : ''}\nStop working on it.`;
    const first = (task.history?.length ?? 1) <= 1;
    const history = task.history ?? [];
    const held = history.slice(0, -1).some(message => messageText(message).includes(HELD_PHRASE));
    const rule = carriesRule(label, task, whole, report) ? `\n${PROGRESS_RULE}` : '';
    if (!first && (whole || held)) {
      // Every later message from the sender (its corrections win over the brief, newest last); the member's own progress and the plugin's hold are not instructions.
      const later = history.slice(1).filter(message => message.role === 'ROLE_USER').map(message => messageText(message).trim()).filter(Boolean);
      return `[task ${task.id} from ${meta.from}] ${messageText(history[0])}${later.length ? `\nLater messages from ${meta.from}, oldest first; the newest one wins:\n${later.map(line => `- ${line}`).join('\n')}` : ''}\n(task_get ${task.id} has the whole history, including your own earlier updates.)${rule}`;
    }
    const head = first ? `[task ${task.id} from ${meta.from}]` : `[task ${task.id}: new message from ${meta.from}]`;
    return `${head} ${text}${rule}`;
  }
  if (isInterruptedState(state)) {
    return `[task ${task.id}: ${meta.to} needs ${stateName === 'auth-required' ? 'authorisation' : 'an answer'}] ${text}\nAnswer with task_reply (taskId "${task.id}", message).`;
  }
  const verb = isTerminalState(state) ? stateName : `now ${stateName}`;
  // A completion is one line: what the orchestrator needs to act on it. Failures and reasons stay longer, it has to read them.
  const line = firstLine(text, state === 'TASK_STATE_COMPLETED' ? COMPLETION_LINE_MAX : OTHER_LINE_MAX);
  const rest = line.more || line.text !== text.trim() ? ` · task_get ${task.id} for the rest` : '';
  return `[task ${task.id} ${verb} by ${meta.to}]${line.text ? ` ${line.text}` : ''}${rest}${artifactLine(task)}`;
}

/** The prompt for a member: one block per task, oldest first. */
export function noticePrompt(label: string, tasks: Task[], options: { whole?: boolean; report?: boolean } = {}): string {
  return tasks.map(task => noticeFor(label, task, options.whole === true, options.report === true)).join('\n\n');
}
