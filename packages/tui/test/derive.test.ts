import { describe, expect, it } from 'vitest';
import { isStuck, memberRows, memberSummary, needsYou, prView, prViews, runHealth, spendView, type GhPr } from '../src/derive';
import { ROW_WIDTH } from '../src/format';
import { memberRight, needLine, prRight } from '../src/rows';
import { member, NOW, snapshot } from './fixtures';

const cost = (totalUsd: number, usd?: number) => ({ members: [], totalUsd, budget: usd ? { usd, goal: 'G1' } : undefined });
const gh = (over: Partial<GhPr> = {}): GhPr => ({ state: 'open', draft: false, title: 'A change', checks: 'pass', review: 'approved', mergeable: 'yes', ...over });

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
  it('is ready to merge when open, green and approved on GitHub', () => {
    expect(prView(pr, gh()).ready).toBe(true);
    expect(prView(pr, gh({ checks: 'none' })).ready).toBe(true);
  });
  it('is not ready with failing or pending checks, a draft, a conflict, or no approval', () => {
    expect(prView(pr, gh({ checks: 'fail' })).ready).toBe(false);
    expect(prView(pr, gh({ checks: 'pending' })).ready).toBe(false);
    expect(prView(pr, gh({ draft: true })).ready).toBe(false);
    expect(prView(pr, gh({ mergeable: 'conflict' })).ready).toBe(false);
    expect(prView(pr, gh({ review: 'none' })).ready).toBe(false);
    expect(prView(pr, gh({ review: 'required' })).ready).toBe(false);
    expect(prView(pr, gh({ review: 'changes' })).ready).toBe(false);
    expect(prView(pr, undefined).ready).toBe(false);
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

const dayOf = (ms: number): string => { const d = new Date(ms); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };

describe('spend and footer', () => {
  it('warns from 80% and flags the cap being passed', () => {
    expect(spendView(snapshot({ cost: cost(50, 100) }))?.level).toBe('ok');
    expect(spendView(snapshot({ cost: cost(82.4, 100) }))).toMatchObject({ level: 'warn', text: '$82.4 / $100', bar: '▇▇▇▇▇▇▇▇░░ 82%' });
    expect(spendView(snapshot({ cost: cost(101, 100) }))?.level).toBe('over');
    expect(spendView(snapshot({ cost: cost(12) }))).toMatchObject({ text: '$12.0', level: 'ok' });
    expect(spendView(snapshot({ cost: { members: [] } }))).toBeUndefined();
  });
  it('an always-on team shows today against its daily budget, the lifetime total only as the detail (the sidebar read $49.8 and looked like a broken $20 budget)', () => {
    const today = (usd: number, lowerBound = false) => ({ day: dayOf(NOW), usd, budgetUsd: 20, counts: 'all' as const, ...(lowerBound ? { lowerBound } : {}) });
    const view = spendView(snapshot({ cost: { ...cost(49.77), today: today(3.89, true) } }), NOW)!;
    expect(view).toMatchObject({ text: 'Today ≥$3.89 / $20', detail: '$49.8 since the start', level: 'ok', bar: expect.stringMatching(/ 19%$/) });
    expect(view.text).not.toContain('49');
    expect(spendView(snapshot({ cost: { ...cost(49.77), today: today(17) } }), NOW)).toMatchObject({ text: 'Today $17.00 / $20', level: 'warn' });
    expect(spendView(snapshot({ cost: { ...cost(49.77), today: today(20.5) } }), NOW)?.level).toBe('over');
    expect(spendView(snapshot({ cost: { ...cost(49.77, 100), today: today(3.89) } }), NOW)?.text).toBe('Today $3.89 / $20');
    expect(spendView(snapshot({ cost: cost(49.77, 100) }), NOW)?.detail).toBeUndefined();
  });
  it('is one short line: needs you, running, stuck, PRs, spend', () => {
    const s = snapshot();
    const line = runHealth(s, prViews(s, {}).open, NOW);
    expect(line).toBe('!1 ▶1 ⚠1 ⎇2 $82.4/$100');
    expect(line.length).toBeLessThanOrEqual(ROW_WIDTH);
  });
  it('the footer shows today against the daily budget for an always-on team', () => {
    const s = snapshot({ cost: { ...cost(49.77), today: { day: dayOf(NOW), usd: 3.89, budgetUsd: 20, counts: 'all' } } });
    expect(runHealth(s, [], NOW)).toContain('$3.89/$20');
    expect(runHealth(s, [], NOW)).not.toContain('49');
  });
  it('without a measured lifetime total the daily line stands alone: no \'since the start\' line (#94 review)', () => {
    const s = snapshot({ cost: { members: [], today: { day: dayOf(NOW), usd: 3.89, budgetUsd: 20, counts: 'all' } } });
    const view = spendView(s, NOW)!;
    expect(view.text).toBe('Today $3.89 / $20');
    expect(view.detail).toBeUndefined();
    expect(runHealth(s, [], NOW)).toContain('$3.89/$20');
  });
  it('the footer carries the lower bound too: ≥ when some turns of the day have no price', () => {
    const s = snapshot({ cost: { ...cost(49.77), today: { day: dayOf(NOW), usd: 3.89, budgetUsd: 20, counts: 'all', lowerBound: true } } });
    expect(runHealth(s, [], NOW)).toContain('≥$3.89/$20');
  });
  it('past midnight, with no new snapshot, yesterday\'s figure is not shown as Today: it reads $0.00 until a turn rewrites the file (#94 review)', () => {
    const yesterday = { day: dayOf(NOW - 24 * 3_600_000), usd: 17, budgetUsd: 20, counts: 'all', lowerBound: true };
    const s = snapshot({ cost: { ...cost(49.77), today: yesterday } });
    expect(spendView(s, NOW - 24 * 3_600_000 + 60_000)).toMatchObject({ text: 'Today ≥$17.00 / $20', level: 'warn' });
    const view = spendView(s, NOW)!;
    expect(view).toMatchObject({ text: 'Today $0.00 / $20', level: 'ok', detail: '$49.8 since the start' });
    expect(view.bar).toMatch(/ 0%$/);
    expect(runHealth(s, [], NOW)).toContain('$0.00/$20');
    expect(runHealth(s, [], NOW)).not.toContain('17');
  });
  it('says how old the data is once it is old', () => {
    const s = snapshot();
    expect(runHealth(s, [], NOW + 5 * 60_000)).toContain('5m old');
  });
});

describe('row text fits 36 columns', () => {
  it('for the longest member labels and states', () => {
    const s = snapshot({ members: [member('reviewer-claude', { agent: 'running', task: { id: 'T-179', state: 'input-required' }, openTasks: 1, lastActiveAt: new Date(NOW - 125 * 60_000).toISOString() })] });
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

describe('team notes are not Needs you (C7 of the Needs you fix)', () => {
  const records = { decisions: [{ id: 'D4', text: 'the stricter review wins', at: 'x' }], followUps: [{ id: 'F9', text: 'restart each server', at: 'x' }, { id: 'F13', text: 'run the tally', at: 'x' }] };
  const empty = { permissions: [], decisions: [], questions: [], followUps: [] };
  it('never lists a decision or follow-up under Needs you, whatever the poll says', () => {
    const s = snapshot({ needsYou: empty, teamRecords: records });
    expect(needsYou(s, [])).toEqual([]);
    const { open } = prViews(s, { 'https://github.com/o/r/pull/46': gh() });
    expect(needsYou(s, open).map(n => n.text)).toEqual(['#46 ready to merge']);
    expect(needsYou(s, open).map(n => n.text).join(' ')).not.toMatch(/stricter|restart|tally/);
  });
  it('keeps the footer alert count to Needs you items only', () => {
    const s = snapshot({ needsYou: empty, teamRecords: records });
    expect(runHealth(s, [], NOW)).toBe('▶1 ⚠1 ⎇0 $82.4/$100');
    expect(runHealth(snapshot(), [], NOW)).toMatch(/^!1 /);
  });
});
