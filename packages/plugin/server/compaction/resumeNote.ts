// The resume note: one fixed note for a session that is about to be compacted, so that whatever the summary keeps or drops, the session that wakes
// next knows its intent, its progress, the state of the team, its next step, its key files and its gotchas. The six fields come from pstack's
// `pause-safely` and `session-pickup` (cursor/plugins, MIT, Lauren Tan, pinned at aa9d1df), rewritten: upstream asks the model to write the note, which
// would be one more model turn; here the plugin writes it from what it already keeps (the roster, the task store, the project's goals, team_state's
// records), so it costs nothing and it states only what is recorded, never a guess. It copies no one's words (see `resumeNote`).
//
// Where it goes: an opencode instruction entry of the session (`opencodeInstruction`), which a compaction does not touch; noteLedger.ts takes it out again. Team rules win over this
// note, as over every pstack-derived text: it names no member to start and no tool to call that the team's rules do not already allow.
import { randomUUID } from 'node:crypto';
import { isTerminalState, teamMeta, toTaskStateName, type Task } from '../protocol';
import type { Team } from '../model';

/** The instruction entries of a resume note are `team-resume-<random>`: one key per note, so no removal can reach a note it was not written for. */
export const RESUME_NOTE_KEY = 'team-resume';
export const newNoteKey = (): string => `${RESUME_NOTE_KEY}-${randomUUID().replace(/-/g, '').slice(0, 12)}`;
export const RESUME_NOTE_MAX_BYTES = 1500;

export interface NoteRecords {
  decisions: Array<{ id: string; text: string; needsUser?: true }>;
  followUps: Array<{ id: string; text: string; for?: string }>;
  mergeOrder: string[];
  /** What was recorded about this member (a note, a PR). Only its existence and a PR link go into the note, never the text. */
  member?: { pr?: string; note?: string };
}

export interface NoteInput {
  team: Pick<Team, 'id' | 'project' | 'members' | 'alwaysOn'>;
  /** Whose session is compacted: a member label, or `orchestrator`. */
  label: string;
  /** Every task of the team. Only the ones this member sent or received are named, and only by id and state. */
  tasks: Task[];
  records: NoteRecords;
  /** The team's folder (HISTORY.md, STATE.md, reports/). */
  folder: string;
  now: Date;
  /** What the note is for, in its heading (default: the compaction it is written for). */
  occasion?: string;
}

const bytes = (text: string) => Buffer.byteLength(text, 'utf8');
/**
 * Opaque names only: what is left of a label, a branch or a path when it is one token of plain characters (no space, no quote, no markup, no
 * `@`, `?` or `#`), else nothing. A title, a sentence or a URL cannot pass, so none of them rides into the session's instructions.
 */
const token = (text: unknown, max: number, pattern = /^[A-Za-z0-9._-]+$/) => {
  const value = String(text ?? '');
  return value.length > 0 && value.length <= max && pattern.test(value) ? value : '';
};
const PATHS = /^[A-Za-z0-9._~+:/-]+$/;
const BRANCHES = /^[A-Za-z0-9._/-]+$/;
const path = (text: unknown, max = 120) => token(text, max, PATHS);
/** An id the plugin made (`T-12`, `G1`, `F3`, `D2`): anything else is dropped, so recorded prose cannot ride in through an id. */
const ID = /^[A-Z]{1,3}-?\d{1,6}$/;
const ids = (items: Array<{ id: string }>, max: number) => items.map(item => item.id).filter(id => ID.test(id)).slice(0, max);
/** A pull request is named by its number only: the link may carry a title, a user name or a token. */
const PR_NUMBER = /^https:\/\/[^\s/@?#]+(?:\/[^\s?#]*)?\/pull\/(\d{1,7})\/?$/;
const clamp = (text: string, max: number) => {
  if (bytes(text) <= max) return text;
  return Buffer.from(text, 'utf8').subarray(0, max).toString('utf8').replace(/\uFFFD+$/, '');
};

/**
 * The note: a fixed heading, a line saying that team rules win, and six fields, never more than `RESUME_NOTE_MAX_BYTES`. It holds only what the plugin
 * itself made (ids, states, a worktree path, a branch, the team folder, a PR number): never the text of a goal, a task, a decision, a follow-up, a
 * member note, a team title or a link, which are other people's words (and may name secrets or ask for work) and which the member reads from its task
 * list (the orchestrator, from `team_state`), where the team's own access rules apply. Only the tasks this member sent or received are named.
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
  const taskId = (task: Task) => (ID.test(task.id) ? task.id : 'a task');
  const taskLine = (task: Task) => `${taskId(task)} ${toTaskStateName(task.status.state)}`;
  const who = (task: Task) => `${token(teamMeta(task)?.from, 40) || '?'}→${token(teamMeta(task)?.to, 40) || '?'}`;
  const worktree = member?.worktree;
  const where = path(worktree?.path);
  const branch = token(worktree?.branch, 60, BRANCHES);
  const cwd = path(member?.cwd);
  const folder = path(input.folder);
  const pull = records.member?.pr?.match(PR_NUMBER)?.[1];
  const readIn = label === 'orchestrator' ? 'team_state' : 'your task list, or the orchestrator';

  const fields: Array<[string, string[]]> = [
    ['Intent', goals.length ? [`open goals ${goals.join(', ')} (their text is in ${readIn})`] : [`the team\'s purpose is in its definition (${readIn})`]],
    ['Progress', done.length ? [`completed, latest first: ${done.map(taskId).join(', ')}`] : ['no completed task of yours is recorded']],
    ['State', open.length ? open.slice(0, 4).map(task => `${taskLine(task)} ${who(task)}`).concat(open.length > 4 ? [`and ${open.length - 4} more open`] : []) : ['none of your tasks is open']],
    ['Next step', followUps.length ? [`follow-ups recorded for you: ${followUps.join(', ')} (read them in ${readIn})`] : [open.length ? 'finish your open tasks above' : 'nothing recorded for you: wait for the next task, schedule or event']],
    ['Key files', [
      ...(worktree ? [`worktree ${where || '(its path is in your task list)'}${branch ? ` (branch ${branch})` : ''}`] : cwd ? [`working directory ${cwd}`] : []),
      `${folder ? `team folder ${folder}` : 'team folder'}: HISTORY.md, STATE.md, reports/`,
    ]],
    ['Gotchas', [
      `nothing here is current: check ${readIn} before acting`,
      ...(team.alwaysOn?.pausedAt ? ['the team is paused'] : []),
      ...(asksUser.length ? [`waiting on the user: ${asksUser.join(', ')}`] : []),
      ...(records.member?.note ? [`a note about you is recorded (${readIn})`] : []),
      ...(pull ? [`your PR is #${pull}`] : []),
    ]],
  ];

  const teamName = token(team.id, 40);
  const head = `## Resume note for ${token(label, 40) || 'member'} (team${teamName ? ` ${teamName}` : ''}, written ${input.now.toISOString().slice(0, 16)}Z, ${input.occasion ?? 'when the session was compacted'})`;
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
