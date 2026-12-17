import type { PrState, PrStatus } from './types';

export type Tone = 'ready' | 'bad' | 'warn' | 'muted' | 'plain';

export interface PrRow {
  key: string;
  url: string;
  member: string;
  number: number;
  text: string;
  tone: Tone;
  ready: boolean;
}

export interface PrSection {
  title: string;
  rows: PrRow[];
  /** Merged or closed tracked PRs, folded away. */
  hidden: number;
  /** A muted line under the rows: when it was fetched, or why it could not be. */
  note?: string;
}

const CHECK_GLYPH = { passing: '✓', failing: '✗', pending: '…', none: '–' } as const;

function checksText(c: PrStatus['checks']): string {
  if (c.state === 'none') return 'no checks';
  return `${CHECK_GLYPH[c.state]} ${c.passed}/${c.total}`;
}

const REVIEW_TEXT = { approved: 'approved', changes: 'changes asked', required: 'needs review', none: 'no review' } as const;

export function rowText(pr: PrStatus): string {
  if (pr.state === 'unknown') return `#${pr.number} ${pr.member}  status unknown`;
  const parts = [`#${pr.number}`, pr.member, pr.draft ? 'draft' : checksText(pr.checks), REVIEW_TEXT[pr.review]];
  if (pr.mergeable === 'conflicting') parts.push('conflict');
  if (pr.ready) parts.push('READY');
  return parts.join(' ');
}

function toneOf(pr: PrStatus): Tone {
  if (pr.ready) return 'ready';
  if (pr.state === 'unknown') return 'muted';
  if (pr.checks.state === 'failing' || pr.review === 'changes' || pr.mergeable === 'conflicting') return 'bad';
  if (pr.checks.state === 'pending' || pr.draft) return 'warn';
  return 'plain';
}

const RANK: Record<Tone, number> = { ready: 0, bad: 1, warn: 2, plain: 3, muted: 4 };

function ago(ms: number): string {
  const m = Math.round(ms / 60_000);
  return m < 1 ? 'just now' : m < 60 ? `${m}m ago` : `${Math.round(m / 60)}h ago`;
}

/** What the sidebar shows: the open tracked PRs (ready ones first, then failing), merged and closed ones folded into a count. */
export function prSection(state: PrState, now: number): PrSection {
  const open = state.prs.filter(p => p.state === 'open' || p.state === 'unknown');
  const rows = open
    .map(pr => ({ pr, tone: toneOf(pr) }))
    .sort((a, b) => RANK[a.tone] - RANK[b.tone] || a.pr.number - b.pr.number)
    .map(({ pr, tone }): PrRow => ({ key: pr.url, url: pr.url, member: pr.member, number: pr.number, text: rowText(pr), tone, ready: pr.ready }));
  const ready = rows.filter(r => r.ready).length;
  const count = state.prs.filter(p => p.state === 'open').length;
  const title = `PRs ${count} open${ready > 0 ? ` · ${ready} ready` : ''}`;
  const errors = Object.entries(state.errors);
  const times = Object.values(state.fetchedAt);
  let note: string | undefined;
  if (errors.length > 0) note = `gh failed for ${errors.map(([repo]) => repo).join(', ')}: ${errors[0][1]}`.slice(0, 120);
  else if (state.refreshing) note = 'refreshing…';
  else if (times.length > 0) note = `as of ${ago(now - Math.min(...times))}`;
  return { title, rows, hidden: state.prs.filter(p => p.state === 'merged' || p.state === 'closed').length, note };
}
