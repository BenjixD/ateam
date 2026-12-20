// The resume note: one fixed note for a session that is about to be compacted, so that whatever the summary keeps or drops, the session that wakes
// next knows its intent, its progress, the state of the team, its next step, its key files and its gotchas. The six fields come from pstack's
// `pause-safely` and `session-pickup` (cursor/plugins, MIT, Lauren Tan, pinned at aa9d1df), rewritten: upstream asks the model to write the note, which
// would be one more model turn; here the plugin writes it from what it already keeps (the roster, the task store, the project's goals, team_state's
// records), so it costs nothing and it states only what is recorded, never a guess.
//
// Where it goes: an opencode instruction entry of the session (`opencodeInstruction`), which a compaction does not touch. Team rules win over this
// note, as over every pstack-derived text: it names no member to start and no tool to call that the team's rules do not already allow.
import { isTerminalState, messageText, teamMeta, toTaskStateName, type Task } from '../protocol';
import type { Team } from '../model';

export const RESUME_NOTE_KEY = 'team-resume';
export const RESUME_NOTE_MAX_BYTES = 1500;

export interface NoteRecords {
  decisions: Array<{ id: string; text: string; needsUser?: true }>;
  followUps: Array<{ id: string; text: string; for?: string }>;
  mergeOrder: string[];
  /** What was recorded about this member (a note, a PR). */
  member?: { pr?: string; note?: string };
}

export interface NoteInput {
  team: Pick<Team, 'name' | 'description' | 'project' | 'members' | 'alwaysOn'>;
  /** Whose session is compacted: a member label, or `orchestrator`. */
  label: string;
  /** Every task of the team. */
  tasks: Task[];
  records: NoteRecords;
  /** The team's folder (HISTORY.md, STATE.md, reports/). */
  folder: string;
  now: Date;
}

const bytes = (text: string) => Buffer.byteLength(text, 'utf8');
const oneLine = (text: string, max: number) => {
  const line = text.replace(/\s+/g, ' ').trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
};
const taskLine = (task: Task, max: number) => {
  const meta = teamMeta(task);
  const text = oneLine(messageText(task.status.message) || messageText(task.history?.[0]), max);
  return `${task.id} ${toTaskStateName(task.status.state)} ${meta?.from ?? '?'}→${meta?.to ?? '?'}${text ? `: ${text}` : ''}`;
};

/** The note: a fixed heading and six fields, each of one to three short items, and never more than `RESUME_NOTE_MAX_BYTES`. */
export function resumeNote(input: NoteInput): string {
  const { team, label, records } = input;
  const mine = (task: Task) => teamMeta(task)?.to === label || teamMeta(task)?.from === label;
  const open = input.tasks.filter(task => !isTerminalState(task.status.state));
  const done = input.tasks
    .filter(task => task.status.state === 'TASK_STATE_COMPLETED' && mine(task))
    .sort((a, b) => (b.status.timestamp ?? '').localeCompare(a.status.timestamp ?? ''))
    .slice(0, 3);
  const goals = (team.project?.goals ?? []).filter(goal => goal.status !== 'done').slice(0, 2);
  const member = team.members.find(m => m.label === label);
  const followUps = records.followUps.filter(item => !item.for || item.for === label).slice(0, 3);
  const asksUser = records.decisions.filter(item => item.needsUser).slice(0, 2);

  const fields: Array<[string, string[]]> = [
    ['Intent', goals.length ? goals.map(goal => `${goal.id} ${oneLine(goal.text, 140)}`) : [oneLine(team.description || team.name, 160)]],
    ['Progress', done.length ? done.map(task => taskLine(task, 90)) : ['no completed task of yours is recorded']],
    ['State', open.length ? open.slice(0, 4).map(task => taskLine(task, 70)).concat(open.length > 4 ? [`and ${open.length - 4} more open`] : []) : ['no task is open']],
    ['Next step', followUps.length ? followUps.map(item => `${item.id} ${oneLine(item.text, 140)}`) : [open.some(mine) ? 'finish the open task above' : 'nothing recorded for you: wait for the next task, schedule or event']],
    ['Key files', [
      ...(member?.worktree ? [`worktree ${member.worktree.path} (branch ${member.worktree.branch})`] : member?.cwd ? [`working directory ${member.cwd}`] : []),
      `team folder ${input.folder}: HISTORY.md (what happened), STATE.md (current state), reports/`,
    ]],
    ['Gotchas', [
      'this note is as of its time, the summary above is lossy: team_state and the task list are current, so check them before acting',
      ...(team.alwaysOn?.pausedAt ? ['the team is paused'] : []),
      ...asksUser.map(item => `waiting on the user: ${item.id} ${oneLine(item.text, 100)}`),
      ...(records.member?.note ? [oneLine(records.member.note, 140)] : []),
      ...(records.member?.pr ? [`your PR: ${records.member.pr}`] : []),
    ]],
  ];

  const head = `## Resume note for ${label} (team ${oneLine(team.name, 60)}, written ${input.now.toISOString().slice(0, 16)}Z, when the session was compacted)`;
  // Trim from the bottom of the longest field until it fits: every field keeps its first item, the fixed heading stays.
  const render = () => [head, ...fields.map(([name, items]) => `- ${name}: ${items.join('; ')}`)].join('\n');
  let text = render();
  while (bytes(text) > RESUME_NOTE_MAX_BYTES) {
    const longest = fields.filter(([, items]) => items.length > 1).sort((a, b) => b[1].join('; ').length - a[1].join('; ').length)[0];
    if (longest) longest[1].pop();
    else {
      const biggest = fields.slice().sort((a, b) => b[1][0].length - a[1][0].length)[0];
      biggest[1][0] = oneLine(biggest[1][0], Math.max(20, biggest[1][0].length - 40));
    }
    text = render();
  }
  return text;
}
