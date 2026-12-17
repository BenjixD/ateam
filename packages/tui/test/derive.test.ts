import { describe, expect, it } from 'vitest';
import { isStuck, memberRows, memberSummary, needsYou, prView, prViews, runHealth, spendView, type GhPr } from '../src/derive';
import { ROW_WIDTH } from '../src/format';
import { memberRight, needLine, prRight } from '../src/rows';
import { NOW, snapshot } from './fixtures';

const gh = (over: Partial<GhPr> = {}): GhPr => ({ state: 'open', draft: false, title: 'A change', checks: 'pass', review: 'none', mergeable: 'yes', ...over });

describe('stuck members', () => {
  const s = snapshot();
  it('flags a member idle more than 10 minutes with an open task', () => {
    expect(isStuck(s.members[1], NOW)).toBe(true);
  });
  it('does not flag one that is running, has no open task, or has been idle under 10 minutes', () => {
    expect(isStuck(s.members[0], NOW)).toBe(false);
    expect(isStuck(s.members[2], NOW)).toBe(false);
    expect(isStuck(s.members[1], NOW - 6 * 60_000)).toBe(false);
  });
  it('lists stuck members first and counts them in the summary', () => {
    const rows = memberRows(s, NOW);
    expect(rows.map(r => r.member.label)).toEqual(['coder-2', 'coder-1', 'reviewer']);
    expect(memberSummary(rows)).toBe('1 running, 2 idle, 1 stuck');
  });
});

describe('PRs', () => {
  const pr = snapshot().trackedPRs[0];
  it('is ready to merge when open, green and approved (here by the team reviewers)', () => {
    expect(prView(pr, gh()).ready).toBe(true);
    expect(prView(pr, gh({ checks: 'none' })).ready).toBe(true);
  });
  it('is not ready with failing or pending checks, a draft, a conflict, or no approval', () => {
    expect(prView(pr, gh({ checks: 'fail' })).ready).toBe(false);
    expect(prView(pr, gh({ checks: 'pending' })).ready).toBe(false);
    expect(prView(pr, gh({ draft: true })).ready).toBe(false);
    expect(prView(pr, gh({ mergeable: 'conflict' })).ready).toBe(false);
    expect(prView(snapshot().trackedPRs[1], gh()).ready).toBe(false);
    expect(prView(pr, gh({ review: 'changes' })).ready).toBe(false);
  });
  it('approves from GitHub too', () => {
    expect(prView(snapshot().trackedPRs[1], gh({ review: 'approved' })).ready).toBe(true);
  });
  it('shows only tracked PRs: an untracked open PR in the poll data never appears', () => {
    const s = snapshot();
    const polled = { 'https://github.com/o/r/pull/46': gh(), 'https://github.com/o/r/pull/99': gh({ title: 'untracked' }) };
    const { open } = prViews(s, polled);
    expect(open.map(v => v.pr.number)).toEqual([46, 47]);
    expect(needsYou(s, open).some(n => n.text.includes('99'))).toBe(false);
  });
  it('folds merged and closed PRs into a count', () => {
    const s = snapshot();
    const { open, done } = prViews(s, { 'https://github.com/o/r/pull/46': gh({ state: 'merged' }), 'https://github.com/o/r/pull/47': gh() });
    expect(open.map(v => v.pr.number)).toEqual([47]);
    expect(done).toBe(1);
  });
  it('puts a ready PR in Needs you after the snapshot\'s own entries', () => {
    const s = snapshot();
    const { open } = prViews(s, { 'https://github.com/o/r/pull/46': gh() });
    expect(needsYou(s, open).map(n => n.text)).toEqual(['coder-1 asks to run rm', '#46 ready to merge']);
  });
});

describe('spend and footer', () => {
  it('warns from 80% and flags the cap being passed', () => {
    expect(spendView(snapshot({ spend: { total: 50, cap: 100 } }))?.level).toBe('ok');
    expect(spendView(snapshot({ spend: { total: 82.4, cap: 100 } }))).toMatchObject({ level: 'warn', text: '$82.4 / $100', bar: '▇▇▇▇▇▇▇▇░░ 82%' });
    expect(spendView(snapshot({ spend: { total: 101, cap: 100 } }))?.level).toBe('over');
    expect(spendView(snapshot({ spend: { total: 12 } }))).toMatchObject({ text: '$12.0', level: 'ok' });
    expect(spendView(snapshot({ spend: undefined }))).toBeUndefined();
  });
  it('is one short line: running, stuck, PRs, spend', () => {
    const s = snapshot();
    const line = runHealth(s, prViews(s, {}).open, NOW);
    expect(line).toBe('▶1 · ⚠1 · 2 PR · $82.4/$100');
    expect(line.length).toBeLessThanOrEqual(ROW_WIDTH);
  });
  it('says how old the data is once it is old', () => {
    const s = snapshot();
    expect(runHealth(s, [], NOW + 5 * 60_000)).toContain('5m old');
  });
});

describe('row text fits 36 columns', () => {
  it('for the longest member labels and states', () => {
    const s = snapshot({ members: [{ label: 'reviewer-claude', state: 'blocked', task: { id: 'T-179', state: 'working' }, stateSince: new Date(NOW - 125 * 60_000).toISOString() }] });
    const row = memberRows(s, NOW)[0];
    expect(`● ${row.member.label} ${memberRight(row)}`.length).toBeLessThanOrEqual(ROW_WIDTH);
  });
  it('for a PR row', () => {
    const pr = prView(snapshot().trackedPRs[1], gh({ draft: true, checks: 'fail', review: 'changes', mergeable: 'conflict' }));
    expect(prRight(pr)).toBe('draft ci✗ rev✗ conflict');
    expect(`⎇ #123 reviewer-claude ${prRight(pr)}`.length).toBeGreaterThan(ROW_WIDTH);
    expect(prRight(prView(snapshot().trackedPRs[1], undefined))).toBe('not polled');
  });
  it('names the member only when the text does not', () => {
    expect(needLine({ member: 'coder-1', text: 'coder-1 asks' })).toBe('coder-1 asks');
    expect(needLine({ member: 'coder-1', text: 'asks' })).toBe('coder-1: asks');
  });
});
