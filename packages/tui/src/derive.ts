// What the sections show, worked out from the snapshot and the last GitHub poll. No I/O and no clock but the `now` passed in.
import { ago, bar, fit, money, ROW_WIDTH } from './format';
import type { NeedItem, Snapshot, SnapshotMember, TrackedPR } from './snapshot';

export const STUCK_AFTER_MS = 10 * 60_000;
export const STALE_AFTER_MS = 2 * 60_000;
export const WARN_SPEND = 0.8;

/** What one GitHub poll learned about a tracked PR. */
export interface GhPr {
  state: 'open' | 'merged' | 'closed';
  draft: boolean;
  title: string;
  checks: 'pass' | 'fail' | 'pending' | 'none';
  /** GitHub's reviewDecision. */
  review: 'approved' | 'changes' | 'required' | 'none';
  mergeable: 'yes' | 'conflict' | 'unknown';
}

export type PrChecks = GhPr['checks'] | 'unknown';

export interface PrView {
  pr: TrackedPR;
  /** Not yet polled: nothing but the snapshot's own fields is known. */
  polled: boolean;
  state: GhPr['state'] | 'unknown';
  draft: boolean;
  title: string;
  checks: PrChecks;
  /** GitHub's review decision: the team's reviewers do not post GitHub reviews, so the snapshot cannot add to it. */
  review: 'approved' | 'changes' | 'required' | 'none';
  conflict: boolean;
  ready: boolean;
}

export function prView(pr: TrackedPR, gh: GhPr | undefined): PrView {
  const review = gh?.review ?? 'none';
  const state = gh?.state ?? 'unknown';
  const draft = gh?.draft ?? false;
  const checks: PrChecks = gh?.checks ?? 'unknown';
  const conflict = gh?.mergeable === 'conflict';
  return {
    pr,
    polled: !!gh,
    state,
    draft,
    title: gh?.title ?? '',
    checks,
    review,
    conflict,
    ready: state === 'open' && !draft && !conflict && (checks === 'pass' || checks === 'none') && review === 'approved',
  };
}

/** The tracked PRs only, open ones first-class: merged and closed ones are folded away into a count. */
export function prViews(snapshot: Snapshot, polled: Record<string, GhPr>): { open: PrView[]; done: number } {
  const views = snapshot.trackedPRs.map(pr => prView(pr, polled[pr.url]));
  const open = views.filter(view => view.state === 'open' || view.state === 'unknown');
  return { open, done: views.length - open.length };
}

export interface MemberRow {
  member: SnapshotMember;
  ageMs?: number;
  stuck: boolean;
}

export function isStuck(member: SnapshotMember, now: number): boolean {
  return member.state === 'idle' && !!member.task?.open && member.since !== undefined && now - member.since > STUCK_AFTER_MS;
}

const ORDER: Record<string, number> = { blocked: 0, error: 1, running: 2, idle: 3, unknown: 4, closed: 5 };

export function memberRows(snapshot: Snapshot, now: number): MemberRow[] {
  return snapshot.members
    .map(member => ({ member, ageMs: member.since === undefined ? undefined : Math.max(0, now - member.since), stuck: isStuck(member, now) }))
    .sort((a, b) => Number(b.stuck) - Number(a.stuck) || ORDER[a.member.state] - ORDER[b.member.state]);
}

export function memberSummary(rows: MemberRow[]): string {
  const counts = new Map<string, number>();
  for (const row of rows) counts.set(row.member.state, (counts.get(row.member.state) ?? 0) + 1);
  const text = [...counts].sort((a, b) => ORDER[a[0]] - ORDER[b[0]]).map(([state, count]) => `${count} ${state}`).join(', ');
  const stuck = rows.filter(row => row.stuck).length;
  return stuck ? `${text}, ${stuck} stuck` : text;
}

export interface Need extends NeedItem {
  /** A derived entry (from the PR poll) rather than one the snapshot listed. */
  derived?: boolean;
}

/** The snapshot's own list, then the PRs that are ready to merge. */
export function needsYou(snapshot: Snapshot, prs: PrView[]): Need[] {
  const ready = prs.filter(view => view.ready).map<Need>(view => ({ kind: 'merge', text: `#${view.pr.number} ready to merge`, member: view.pr.member, pr: view.pr.url, derived: true }));
  const listed = snapshot.needsYou.filter(item => !(item.kind === 'merge' && item.pr && ready.some(entry => entry.pr === item.pr)));
  return [...listed, ...ready];
}

const cents = (value: number): string => `$${value.toFixed(2)}`;
const whole = (value: number): string => (Number.isInteger(value) ? `$${value}` : cents(value));

export interface SpendView {
  text: string;
  bar?: string;
  /** A second, quieter line: an always-on team's lifetime total. */
  detail?: string;
  fraction?: number;
  level: 'ok' | 'warn' | 'over';
}

/** The local day of `now`, YYYY-MM-DD: the form the plugin writes `today.day` in. */
const dayOf = (ms: number): string => {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

/**
 * What an always-on team spent today. The snapshot is written when something happens, so one that was last written yesterday
 * still holds yesterday's figure: past midnight that is not today's, and nothing has been spent since (any turn rewrites it).
 */
const todayOf = (spend: NonNullable<Snapshot['spend']>, now: number): { day: string; usd: number; budget: number; lowerBound: boolean } | undefined => {
  const today = spend.today;
  if (!today) return undefined;
  return today.day === dayOf(now) ? today : { day: dayOf(now), usd: 0, budget: today.budget, lowerBound: false };
};

export function spendView(snapshot: Snapshot, now: number = Date.now()): SpendView | undefined {
  const spend = snapshot.spend;
  if (!spend) return undefined;
  const today = todayOf(spend, now);
  if (today) {
    const fraction = today.budget > 0 ? today.usd / today.budget : 0;
    return {
      text: `Today ${today.lowerBound ? '≥' : ''}${cents(today.usd)} / ${whole(today.budget)}`,
      bar: `${bar(fraction, 10)} ${Math.round(fraction * 100)}%`,
      ...(spend.total === undefined ? {} : { detail: `${money(spend.total)} since the start` }),
      fraction,
      level: fraction >= 1 ? 'over' : fraction >= WARN_SPEND ? 'warn' : 'ok',
    };
  }
  if (spend.total === undefined) return undefined;
  if (!spend.cap) return { text: money(spend.total), level: 'ok' };
  const fraction = spend.total / spend.cap;
  return {
    text: `${money(spend.total)} / ${money(spend.cap)}`,
    bar: `${bar(fraction, 10)} ${Math.round(fraction * 100)}%`,
    fraction,
    level: fraction >= 1 ? 'over' : fraction >= WARN_SPEND ? 'warn' : 'ok',
  };
}

export const isStale = (snapshot: Snapshot, now: number): boolean => snapshot.generatedAt > 0 && now - snapshot.generatedAt > STALE_AFTER_MS;

/** The footer: `!n` for what waits on the user (the Needs you count), running, stuck, open PRs, spend, and how old the data is when it is old. */
export function runHealth(snapshot: Snapshot, prs: PrView[], now: number): string {
  const alerts = needsYou(snapshot, prs).length;
  const running = snapshot.members.filter(member => member.state === 'running').length;
  const stuck = snapshot.members.filter(member => isStuck(member, now)).length;
  const spend = snapshot.spend;
  const parts = alerts ? [`!${alerts}`, `▶${running}`] : [`▶${running}`];
  if (stuck) parts.push(`⚠${stuck}`);
  parts.push(`⎇${prs.length}`);
  const today = spend && todayOf(spend, now);
  const shown = today ? `${today.lowerBound ? '≥' : ''}${cents(today.usd)}/${whole(today.budget)}` : spend?.total === undefined ? undefined : spend.cap ? `${money(spend.total)}/${money(spend.cap)}` : money(spend.total);
  if (shown) parts.push(shown);
  if (isStale(snapshot, now)) parts.push(`${ago(now - snapshot.generatedAt)} old`);
  return fit(parts.join(' '), ROW_WIDTH);
}
