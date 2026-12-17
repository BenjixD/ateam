// The team's derived `snapshot.json` (written by the Paseo plugin next to STATE.md) as the sidebar reads it. The file is the
// contract: the sidebar never parses STATE.md or team.json internals for state. Every field but `schema` is optional on the way
// in and defaulted here, so a snapshot from a newer or older writer degrades to fewer rows instead of a crash.

export const SNAPSHOT_SCHEMA = 1;

export type MemberState = 'running' | 'idle' | 'blocked' | 'closed' | 'error' | 'unknown';

export interface SnapshotMember {
  label: string;
  state: MemberState;
  /** The state as the snapshot wrote it. */
  rawState: string;
  task?: { id: string; title?: string; open: boolean };
  /** Epoch ms since which the member is in this state. */
  since?: number;
  /** The member's iTerm session id. */
  paneId?: string;
}

export interface NeedItem {
  kind: string;
  text: string;
  member?: string;
  pr?: string;
}

export interface TrackedPR {
  url: string;
  repo: string;
  number: number;
  member?: string;
  title?: string;
  /** Reviews the team's own reviewers gave, when the snapshot knows them (GitHub's reviewDecision may be empty on this team). */
  reviews?: { approved: number; required: number };
}

export interface Spend {
  total: number;
  cap?: number;
}

export interface Snapshot {
  schema: number;
  /** Epoch ms. */
  generatedAt: number;
  team: { id: string; name: string; directory: string };
  members: SnapshotMember[];
  needsYou: NeedItem[];
  trackedPRs: TrackedPR[];
  spend?: Spend;
}

export type SnapshotRead =
  | { ok: true; snapshot: Snapshot }
  | { ok: false; reason: 'missing' | 'unsupported' | 'invalid'; detail?: string };

const str = (value: unknown): string | undefined => (typeof value === 'string' && value.trim() ? value.trim() : undefined);
const num = (value: unknown): number | undefined => (typeof value === 'number' && Number.isFinite(value) ? value : undefined);
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const obj = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;

function time(value: unknown): number | undefined {
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined;
  const text = str(value);
  if (!text) return undefined;
  const ms = Date.parse(text);
  return Number.isNaN(ms) ? undefined : ms;
}

const STATES: Record<string, MemberState> = {
  running: 'running', working: 'running', active: 'running', initializing: 'running', submitted: 'running',
  idle: 'idle', waiting: 'idle', done: 'idle',
  blocked: 'blocked', 'input-required': 'blocked', 'auth-required': 'blocked',
  closed: 'closed', retired: 'closed', archived: 'closed', stopped: 'closed',
  error: 'error', failed: 'error',
};

export const memberState = (raw: string | undefined): MemberState => STATES[(raw ?? '').toLowerCase()] ?? 'unknown';

const CLOSED_TASK = new Set(['completed', 'failed', 'rejected', 'canceled', 'cancelled', 'done', 'closed']);

const PR_URL = /^https:\/\/github\.com\/([^/\s]+\/[^/\s]+)\/pull\/(\d+)/;

/** `owner/name` and the number of a GitHub PR url. */
export function parsePrUrl(url: string): { repo: string; number: number } | undefined {
  const match = PR_URL.exec(url);
  return match ? { repo: match[1], number: Number(match[2]) } : undefined;
}

function member(raw: unknown): SnapshotMember | undefined {
  const entry = obj(raw);
  const label = str(entry?.label);
  if (!entry || !label) return undefined;
  const rawState = str(entry.state) ?? 'unknown';
  const task = obj(entry.task);
  const taskId = str(task?.id);
  return {
    label,
    state: memberState(rawState),
    rawState,
    task: taskId ? { id: taskId, title: str(task?.title), open: !CLOSED_TASK.has((str(task?.state) ?? 'working').toLowerCase()) } : undefined,
    since: time(entry.since ?? entry.stateSince),
    paneId: str(entry.paneId ?? entry.paneSessionId),
  };
}

function trackedPr(raw: unknown): TrackedPR | undefined {
  const entry = obj(raw);
  const url = str(entry?.url);
  if (!entry || !url) return undefined;
  const parsed = parsePrUrl(url);
  const repo = str(entry.repo) ?? parsed?.repo;
  const number = num(entry.number) ?? parsed?.number;
  if (!repo || number === undefined) return undefined;
  const reviews = obj(entry.reviews);
  const approved = num(reviews?.approved);
  return {
    url,
    repo,
    number,
    member: str(entry.member),
    title: str(entry.title),
    reviews: approved === undefined ? undefined : { approved, required: num(reviews?.required) ?? approved },
  };
}

function need(raw: unknown): NeedItem | undefined {
  const entry = obj(raw);
  const text = str(entry?.text);
  if (!entry || !text) return undefined;
  return { kind: str(entry.kind) ?? 'note', text, member: str(entry.member), pr: str(entry.pr) };
}

export function parseSnapshot(text: string): SnapshotRead {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    return { ok: false, reason: 'invalid', detail: (error as Error).message };
  }
  const root = obj(raw);
  if (!root) return { ok: false, reason: 'invalid', detail: 'not an object' };
  if (root.schema !== SNAPSHOT_SCHEMA) return { ok: false, reason: 'unsupported', detail: `schema ${String(root.schema)}` };
  const team = obj(root.team);
  const spend = obj(root.spend);
  const total = num(spend?.total);
  return {
    ok: true,
    snapshot: {
      schema: SNAPSHOT_SCHEMA,
      generatedAt: time(root.generatedAt) ?? 0,
      team: { id: str(team?.id) ?? '', name: str(team?.name) ?? '', directory: str(team?.directory) ?? '' },
      members: list(root.members).map(member).filter((entry): entry is SnapshotMember => !!entry),
      needsYou: list(root.needsYou).map(need).filter((entry): entry is NeedItem => !!entry),
      trackedPRs: list(root.trackedPRs).map(trackedPr).filter((entry): entry is TrackedPR => !!entry),
      spend: total === undefined ? undefined : { total, cap: num(spend?.cap) },
    },
  };
}
