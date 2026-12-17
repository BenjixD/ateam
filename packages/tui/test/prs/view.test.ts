import { describe, expect, test } from 'vitest';
import { parseRepoAnswer } from '../../src/prs/query';
import { prSection, rowText } from '../../src/prs/view';
import type { PrState } from '../../src/prs/types';
import { answer, bad, ok, running, tracked } from './helpers';

const state = (prs: Parameters<typeof answer>[0], list = Object.keys(prs).map(n => tracked(Number(n), `coder-${n}`)), extra: Partial<PrState> = {}): PrState =>
  ({ prs: parseRepoAnswer(answer(prs), list), fetchedAt: { 'o/r': 1_000_000 }, errors: {}, refreshing: false, ...extra });

describe('prSection', () => {
  const s = state({
    1: { checks: [ok, ok], reviewDecision: 'APPROVED' },
    2: { checks: [ok, bad] },
    3: { checks: [running] },
    4: { state: 'MERGED', checks: [ok] },
    5: { state: 'CLOSED' },
    6: { checks: [ok] },
  });
  const section = prSection(s, 1_000_000 + 12 * 60_000);

  test('open PRs only, ready first, then failing, then the rest; merged and closed are counted', () => {
    expect(section.rows.map(r => r.number)).toEqual([1, 2, 3, 6]);
    expect(section.rows.map(r => r.tone)).toEqual(['ready', 'bad', 'warn', 'plain']);
    expect(section.hidden).toBe(2);
    expect(section.title).toBe('PRs 4 open · 1 ready');
  });

  test('a row says the PR, who, checks, review, and READY', () => {
    expect(section.rows[0].text).toBe('#1 coder-1 ✓ 2/2 approved READY');
    expect(section.rows[1].text).toBe('#2 coder-2 ✗ 1/2 no review');
    expect(section.rows[2].text).toBe('#3 coder-3 … 0/1 no review');
  });

  test('says when it was fetched, what failed, or that it is refreshing', () => {
    expect(section.note).toBe('as of 12m ago');
    expect(prSection({ ...s, errors: { 'o/r': 'HTTP 502' } }, 0).note).toBe('gh failed for o/r: HTTP 502');
    expect(prSection({ ...s, refreshing: true }, 0).note).toBe('refreshing…');
  });

  test('a PR with no answer is a muted unknown row', () => {
    const u = state({ 8: null });
    expect(prSection(u, 0).rows).toMatchObject([{ number: 8, tone: 'muted', text: '#8 coder-8  status unknown' }]);
    expect(rowText(u.prs[0])).toContain('status unknown');
  });

  test('nothing tracked: no rows, title says 0 open', () => {
    expect(prSection({ prs: [], fetchedAt: {}, errors: {}, refreshing: false }, 0)).toMatchObject({ title: 'PRs 0 open', rows: [], hidden: 0 });
  });
});
