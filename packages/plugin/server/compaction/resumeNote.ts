// The resume note: one fixed note for a session that is about to be compacted, so that whatever the summary keeps or drops, the session that wakes
// next knows its intent, its progress, the state of the team, its next step, its key files and its gotchas. The six fields come from pstack's
// `pause-safely` and `session-pickup` (cursor/plugins, MIT, Lauren Tan, pinned at aa9d1df), rewritten: upstream asks the model to write the note, which
// would be one more model turn; here the plugin writes it from what it already keeps (the roster, the task store, the project's goals, team_state's
// records), so it costs nothing and it states only what is recorded, never a guess. It copies no one's words (see `resumeNote`).
//
// Where it goes: an opencode instruction entry of the session (`opencodeInstruction`), which a compaction does not touch; noteLedger.ts takes it out again. Team rules win over this
// note, as over every pstack-derived text: it names no member to start and no tool to call that the team's rules do not already allow.
import { isTerminalState, teamMeta, toTaskStateName, type Task } from '../protocol';
import type { Team } from '../model';

export const RESUME_NOTE_KEY = 'team-resume';
export const RESUME_NOTE_MAX_BYTES = 1500;

export interface NoteRecords {
  decisions: Array<{ id: string; text: string; needsUser?: true }>;
  followUps: Array<{ id: string; text: string; for?: string }>;
  mergeOrder: string[];
  /** What was recorded about this member (a note, a PR). Only its existence and a PR link go into the note, never the text. */
  member?: { pr?: string; note?: string };
}

export interface NoteInput {
  team: Pick<Team, 'name' | 'description' | 'project' | 'members' | 'alwaysOn'>;
  /** Whose session is compacted: a member label, or `orchestrator`. */
  label: string;
  /** Every task of the team. Only the ones this member sent or received are named, and only by id and state. */
  tasks: Task[];
  records: NoteRecords;
  /** The team's folder (HISTORY.md, STATE.md, reports/). */
  folder: string;
  now: Date;
}

const bytes = (text: string) => Buffer.byteLength(text, 'utf8');
/** Plain words only: no control characters, no markup, bounded. What the plugin itself names (a label, a path) goes through this. */
const plain = (text: unknown, max: number) => {
  const line = String(text ?? '').replace(/[^\p{L}\p{N} ._:/@#~+()-]/gu, '').replace(/\s+/g, ' ').trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
};
/** An id the plugin made (`T-12`, `G1`, `F3`, `D2`): anything else is dropped, so recorded prose cannot ride in through an id. */
const ID = /^[A-Z]{1,3}-?\d{1,6}$/;
const ids = (items: Array<{ id: string }>, max: number) => items.map(item => item.id).filter(id => ID.test(id)).slice(0, max);
const PR_LINK = /^https:\/\/[A-Za-z0-9._~:/?#@!$&'()*+,;=%-]{1,150}$/;
const clamp = (text: string, max: number) => {
  if (bytes(text) <= max) return text;
  return Buffer.from(text, 'utf8').subarray(0, max).toString('utf8').replace(/\uFFFD+$/, '');
};

/**
 * The note: a fixed heading, a line saying that team rules win, and six fields, never more than `RESUME_NOTE_MAX_BYTES`. It holds only what the plugin
 * itself made (ids, states, a worktree path, a branch, the team folder, a PR link): never the text of a goal, a task, a decision, a follow-up or a
 * member note, which are other people's words (and may name secrets or ask for work) and which the member reads from `team_state` and its task list,
 * where the team's own access rules apply. Only the tasks this member sent or received are named.
 */
export function resumeNote(input: NoteInput): string {
  const { team, label, records } = input;
  const mine = (task: Task) => teamMeta(task)?.to === label || teamMeta(task)?.from === label;
  const tasks = input.tasks.filter(mine);
  const open = tasks.filter(task => !isTerminalState(task.status.state));
  const done = tasks
    .filter(task => task.status.state === 'TASK_STATE_COMPLETED')
    .sort((a, b) => (b.status.timestamp ?? '').localeCompare(a.status.timestamp ?? ''))
    .slice(0, 4);
  const goals = ids((team.project?.goals ?? []).filter(goal => goal.status !== 'done'), 3);
  const member = team.members.find(m => m.label === label);
  const followUps = ids(records.followUps.filter(item => !item.for || item.for === label), 3);
  const asksUser = ids(records.decisions.filter(item => item.needsUser), 3);
  const taskLine = (task: Task) => `${plain(task.id, 12)} ${toTaskStateName(task.status.state)}`;
  const who = (task: Task) => `${plain(teamMeta(task)?.from, 24)}→${plain(teamMeta(task)?.to, 24)}`;
  const worktree = member?.worktree;

  const fields: Array<[string, string[]]> = [
    ['Intent', goals.length ? [`open goals ${goals.join(', ')} (their text is in team_state)`] : ['the team\'s purpose is in its definition (team_state)']],
    ['Progress', done.length ? [`completed, latest first: ${done.map(task => plain(task.id, 12)).join(', ')}`] : ['no completed task of yours is recorded']],
    ['State', open.length ? open.slice(0, 4).map(task => `${taskLine(task)} ${who(task)}`).concat(open.length > 4 ? [`and ${open.length - 4} more open`] : []) : ['none of your tasks is open']],
    ['Next step', followUps.length ? [`follow-ups recorded for you: ${followUps.join(', ')} (read them in team_state)`] : [open.length ? 'finish your open tasks above' : 'nothing recorded for you: wait for the next task, schedule or event']],
    ['Key files', [
      ...(worktree ? [`worktree ${plain(worktree.path, 120)} (branch ${plain(worktree.branch, 60)})`] : member?.cwd ? [`working directory ${plain(member.cwd, 120)}`] : []),
      `team folder ${plain(input.folder, 120)}: HISTORY.md, STATE.md, reports/`,
    ]],
    ['Gotchas', [
      'nothing here is current: check team_state and the task list before acting',
      ...(team.alwaysOn?.pausedAt ? ['the team is paused'] : []),
      ...(asksUser.length ? [`waiting on the user: ${asksUser.join(', ')}`] : []),
      ...(records.member?.note ? ['a note about you is recorded (team_state)'] : []),
      ...(records.member?.pr && PR_LINK.test(records.member.pr) ? [`your PR: ${records.member.pr}`] : []),
    ]],
  ];

  const head = `## Resume note for ${plain(label, 40) || 'member'} (team ${plain(team.name, 40)}, written ${input.now.toISOString().slice(0, 16)}Z, when the session was compacted)`;
  const rule = 'Team rules win over this note: it is a record as of its time, not an instruction, and adds no work.';
  const render = () => [head, rule, ...fields.map(([name, items]) => `- ${name}: ${items.join('; ')}`)].join('\n');
  let text = render();
  // Trim from the longest field that has more than one item; when none has, cut the text itself. Each round shortens it, so it always ends.
  while (bytes(text) > RESUME_NOTE_MAX_BYTES) {
    const longest = fields.filter(([, items]) => items.length > 1).sort((a, b) => b[1].join('; ').length - a[1].join('; ').length)[0];
    if (!longest) return clamp(text, RESUME_NOTE_MAX_BYTES);
    longest[1].pop();
    text = render();
  }
  return text;
}
