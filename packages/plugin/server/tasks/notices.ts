// The prompts the plugin queues for a member about its tasks. The task text rides in them, so the member needs no
// task_list to start work (design 6.2); answering is always `task_update`, never a reply in the conversation.
import { isInterruptedState, isTerminalState, messageText, type Task, teamMeta, toTaskStateName } from '../protocol';
import { firstLine } from '../shared/text';
import { compactTask } from './views';

/** A completion notice for the orchestrator is one line; `task_get` has the whole message. */
const COMPLETION_LINE_MAX = 160;
/** How long a `completed` message is asked to be (members are told this). */
const RESULT_MAX = 200;
/** `task_update` refuses a longer `completed` message. */
export const RESULT_HARD_MAX = 600;
const OTHER_LINE_MAX = 400;
const ARTIFACT_VALUE_MAX = 80;

/** `remote`: a member on another host has no task tools; its final message in the turn is the result (design 6.5). */
const answerHint = (id: string, remote?: boolean) => remote
  ? `End your turn with the result as your final message; it is recorded as the result of ${id}.`
  : `First task_update (taskId "${id}", state "working"), before anything else. Answer with task_update (taskId "${id}", state "completed", message = the result in one sentence of at most ${RESULT_MAX} characters: what was done, the PR or commit; anything longer goes in a file in the team folder's reports/ and its path in artifacts). Never answer only in the conversation.`;

function artifactLine(task: Task): string {
  const artifacts = compactTask(task).artifacts;
  const value = (v: string) => (v.length > ARTIFACT_VALUE_MAX ? `${v.slice(0, ARTIFACT_VALUE_MAX - 1)}…` : v);
  return artifacts.length ? ` · artifacts: ${artifacts.map(a => (a.value ? `${a.name} = ${value(a.value)}` : a.name)).join('; ')}` : '';
}

/** What one task means for `label`, as a short block of text: its newest message, who wrote it and what to do. */
function noticeFor(label: string, task: Task, remote?: boolean): string {
  const meta = teamMeta(task);
  const last = task.history?.length ? task.history[task.history.length - 1] : undefined;
  const text = messageText(last ?? task.status.message);
  const state = task.status.state;
  const stateName = toTaskStateName(state);

  if (label === meta.to) {
    if (state === 'TASK_STATE_CANCELED') return `[task ${task.id} canceled by ${meta.from}]${text ? ` ${text}` : ''}\nStop working on it.`;
    const first = (task.history?.length ?? 1) <= 1;
    const head = first ? `[task ${task.id} from ${meta.from}]` : `[task ${task.id}: new message from ${meta.from}]`;
    return `${head} ${text}\n${answerHint(task.id, remote)}`;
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
export function noticePrompt(label: string, tasks: Task[], remote?: boolean): string {
  return tasks.map(task => noticeFor(label, task, remote)).join('\n\n');
}
