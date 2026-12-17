// The team's `snapshot.json` as the sidebar uses it. The file's types and reader are the Paseo plugin's own (`snapshotFile.ts`, a
// byte copy that a drift test keeps equal to `packages/plugin/server/team/snapshotFile.ts`); this module turns a file of schema 1
// into the smaller shape the sections work from. The sidebar never parses STATE.md.
import { readSnapshotFile, type SnapshotFile } from './snapshotFile';

export type MemberState = 'running' | 'idle' | 'blocked' | 'closed' | 'error' | 'unknown';

export interface SnapshotMember {
  label: string;
  state: MemberState;
  /** The agent's status as the file gave it, or `retired`/`planned`. */
  rawState: string;
  task?: { id: string; title?: string; open: boolean };
  /** Epoch ms of the member's last activity: the clock the time in state counts from. */
  since?: number;
  /** The member's iTerm session id. */
  paneId?: string;
}

export interface NeedItem {
  kind: 'permission' | 'question' | 'decision' | 'follow-up' | 'merge';
  text: string;
  member?: string;
  pr?: string;
}

/** One of the team's own notes (a decision or a follow-up it recorded): shown apart from what waits on the user. */
export interface TeamRecord {
  id: string;
  text: string;
}

export type Verdict = 'met' | 'unmet' | 'partial';

export interface GoalCriterion {
  id: string;
  text: string;
  kind?: string;
  by?: string;
  /** Only when a verdict is known. */
  verdict?: Verdict;
}

export interface Goal {
  id: string;
  title: string;
  status: 'active' | 'done';
  /** The version of the goal's spec, and where it stands (approved or proposed). */
  spec?: { version: number; state: 'approved' | 'proposed' | 'draft' };
  criteria: GoalCriterion[];
}

export interface TrackedPR {
  url: string;
  repo: string;
  number: number;
  member?: string;
}

export interface Spend {
  total: number;
  cap?: number;
}

export interface Snapshot {
  /** Epoch ms. */
  generatedAt: number;
  team: { id: string; name: string };
  members: SnapshotMember[];
  /** Only what waits on the user. */
  needsYou: NeedItem[];
  /** The team's own records: never part of `needsYou`. */
  records: { decisions: TeamRecord[]; followUps: TeamRecord[] };
  goals: Goal[];
  trackedPRs: TrackedPR[];
  spend?: Spend;
}

export type SnapshotRead =
  | { ok: true; snapshot: Snapshot }
  | { ok: false; reason: 'missing' | 'unsupported' | 'invalid'; detail?: string };

const time = (value: string | undefined): number | undefined => {
  if (!value) return undefined;
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? undefined : ms;
};

const AGENT: Record<string, MemberState> = { running: 'running', initializing: 'running', idle: 'idle', closed: 'closed', archived: 'closed', error: 'error', unknown: 'unknown' };
const BLOCKED_TASK = new Set(['input-required', 'auth-required']);

function adaptMember(member: SnapshotFile['members'][number]): SnapshotMember {
  const agent = AGENT[member.agent ?? 'unknown'] ?? 'unknown';
  const active = member.state === 'active';
  const blocked = active && !!member.task && BLOCKED_TASK.has(member.task.state) && (agent === 'running' || agent === 'idle');
  return {
    label: member.label,
    state: !active ? 'closed' : blocked ? 'blocked' : agent,
    rawState: active ? member.agent ?? 'unknown' : member.state,
    task: member.task ? { id: member.task.id, title: member.task.title, open: (member.openTasks ?? 0) > 0 } : undefined,
    since: time(member.lastActiveAt),
    paneId: member.paneSessionId,
  };
}

/** Until the file says otherwise a goal is active; a goal without criteria or a spec is just an id and a title. */
function adaptGoals(goals: unknown): Goal[] {
  if (!Array.isArray(goals)) return [];
  return goals.flatMap<Goal>((goal: any) => {
    if (!goal || typeof goal.id !== 'string') return [];
    return [{
      id: goal.id,
      title: String(goal.title ?? goal.text ?? ''),
      status: goal.status === 'done' ? 'done' : 'active',
      spec: goal.spec && typeof goal.spec.version === 'number' ? { version: goal.spec.version, state: goal.spec.state === 'approved' ? 'approved' : goal.spec.state === 'proposed' ? 'proposed' : 'draft' } : undefined,
      criteria: Array.isArray(goal.criteria) ? goal.criteria.flatMap((c: any) => (c && typeof c.id === 'string' ? [{ id: c.id, text: String(c.text ?? ''), kind: c.kind, by: c.by, verdict: c.verdict === 'met' || c.verdict === 'unmet' || c.verdict === 'partial' ? c.verdict : undefined }] : [])) : [],
    }];
  });
}

export function adaptSnapshot(file: SnapshotFile): Snapshot {
  const needs = file.needsYou;
  const cost = file.cost;
  return {
    generatedAt: time(file.generatedAt) ?? 0,
    team: { id: file.team?.id ?? '', name: file.team?.name ?? '' },
    members: (file.members ?? []).filter(member => member.state === 'active').map(adaptMember),
    needsYou: [
      ...(needs?.permissions ?? []).map<NeedItem>(item => ({ kind: 'permission', text: item.text, member: item.member })),
      ...(needs?.questions ?? []).map<NeedItem>(item => ({ kind: 'question', text: `${item.goal} ${item.id}: ${item.text} (proposed: ${item.proposed})` })),
      // A file without `teamRecords` was written before the plugin told the team's own records from what waits on the user: its
      // decisions and follow-ups are all the open ones, so none of them is known to wait on the user.
      ...(file.teamRecords ? needs?.decisions ?? [] : []).map<NeedItem>(item => ({ kind: 'decision', text: `${item.id}: ${item.text}` })),
      ...(file.teamRecords ? needs?.followUps ?? [] : []).map<NeedItem>(item => ({ kind: 'follow-up', text: `${item.id}: ${item.text}` })),
    ],
    records: {
      decisions: (file.teamRecords?.decisions ?? []).map(item => ({ id: item.id, text: item.text })),
      followUps: (file.teamRecords?.followUps ?? []).map(item => ({ id: item.id, text: item.text })),
    },
    goals: adaptGoals(file.goals),
    trackedPRs: (file.trackedPRs ?? []).map(pr => ({ url: pr.url, repo: pr.repo, number: pr.number, member: pr.member })),
    spend: cost?.totalUsd === undefined ? undefined : { total: cost.totalUsd, cap: cost.budget?.usd },
  };
}

/** The text of a snapshot.json: a schema other than 1 is `unsupported` and nothing else of it is read. */
export function parseSnapshot(text: string): SnapshotRead {
  const read = readSnapshotFile(text);
  if (read.ok) return { ok: true, snapshot: adaptSnapshot(read.snapshot) };
  return read.reason === 'unsupported'
    ? { ok: false, reason: 'unsupported', detail: `schema ${String(read.schema)}` }
    : { ok: false, reason: 'invalid' };
}
