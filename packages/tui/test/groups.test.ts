import { describe, expect, it } from 'vitest';
import { needsYou, prViews, type GhPr } from '../src/derive';
import { ROW_WIDTH } from '../src/format';
import { groupLines, needsGroups, notesGroups, toggled, toggledAll } from '../src/groups';
import { snapshot } from './fixtures';

const decision = (id: string, text: string) => ({ id, text, at: 'x' });
const gh = (over: Partial<GhPr> = {}): GhPr => ({ state: 'open', draft: false, title: 'A change', checks: 'pass', review: 'approved', mergeable: 'yes', ...over });

const s = snapshot({
  needsYou: {
    permissions: [{ member: 'coder-1', text: 'coder-1 asks: rm -rf eval-dist' }],
    decisions: [decision('D40', 'Merge #51 after review?')],
    questions: [],
    followUps: [{ id: 'F1', text: 'Rebase #46', for: 'user', at: 'x' }, { id: 'F2', text: 'Tell the user the sidebar is live', for: 'user', at: 'x' }],
  },
  teamRecords: { decisions: [decision('D4', 'the stricter review wins'), decision('D5', 'x')], followUps: [{ id: 'F9', text: 'restart each running server once so the new tool loads', at: 'x' }] },
});
const lines = (groups: ReturnType<typeof needsGroups>, open: string[] = []) => groupLines(groups, new Set(open)).map(line => line.text);

describe('Needs you: summary rows', () => {
  const groups = needsGroups(needsYou(s, []));
  it('starts collapsed, one row per kind that has items', () => {
    expect(lines(groups)).toEqual(['▶ 1 permission request', '▶ 1 open decision', '▶ 2 open follow-ups']);
  });
  it('has no row for a kind with nothing in it, and no rows at all when nothing waits', () => {
    expect(groups.map(g => g.key)).not.toContain('needs:question');
    expect(groupLines(needsGroups(needsYou(snapshot(), [])), new Set())).toHaveLength(1);
    expect(needsGroups(needsYou(snapshot({ needsYou: { permissions: [], decisions: [], questions: [], followUps: [] } }), []))).toEqual([]);
  });
  it('expands one row to its full list under it, the others stay closed', () => {
    expect(lines(groups, ['needs:follow-up'])).toEqual(['▶ 1 permission request', '▶ 1 open decision', '▼ 2 open follow-ups', '  F1: Rebase #46', '  F2: Tell the user the sidebar is live']);
  });
  it('lists a PR that is ready to merge as its own row, and a click on its item can open it', () => {
    const open = prViews(s, { 'https://github.com/o/r/pull/46': gh() }).open;
    const merge = groupLines(needsGroups(needsYou(s, open)), new Set(['needs:merge'])).filter(line => line.key === 'needs:merge');
    expect(merge.map(line => line.text)).toEqual(['▼ 1 ready to merge', '  coder-2: #46 ready to merge']);
    expect(merge[1].pr).toBe('https://github.com/o/r/pull/46');
  });
});

describe('Team notes: summary rows', () => {
  const groups = notesGroups(s);
  it('starts collapsed, one row per kind, never an alert tone', () => {
    expect(lines(groups)).toEqual(['▶ 2 decisions', '▶ 1 follow-up']);
    expect(new Set(groups.map(g => g.tone))).toEqual(new Set(['muted']));
  });
  it('expands to the full list, and has no row for an empty kind', () => {
    expect(lines(groups, ['notes:decision'])).toEqual(['▼ 2 decisions', '  D4 the stricter review wins', '  D5 x', '▶ 1 follow-up']);
    expect(notesGroups(snapshot()).map(g => g.key)).toEqual([]);
  });
  it('keeps team records out of Needs you', () => {
    expect(lines(needsGroups(needsYou(s, [])), ['needs:decision', 'needs:follow-up', 'needs:permission']).join(' ')).not.toMatch(/stricter|restart each/);
  });
});

describe('click and keyboard toggles', () => {
  const groups = [...needsGroups(needsYou(s, [])), ...notesGroups(s)];
  it('a click on a summary row opens its list, and a second click closes it', () => {
    let open = new Set<string>();
    const clickOn = (text: string) => {
      const line = groupLines(groups, open).find(entry => entry.kind === 'summary' && entry.text.includes(text))!;
      open = toggled(open, line.key);
    };
    clickOn('open decision');
    expect(groupLines(groups, open).map(l => l.text)).toContain('  D40: Merge #51 after review?');
    clickOn('open decision');
    expect(groupLines(groups, open).map(l => l.text)).not.toContain('  D40: Merge #51 after review?');
    expect(open.size).toBe(0);
  });
  it('the row state is kept per row: opening one does not open another', () => {
    const open = toggled(new Set(), 'notes:decision');
    expect(lines(groups, [...open])).toContain('▶ 1 open decision');
    expect(lines(groups, [...open])).toContain('▼ 2 decisions');
  });
  it('the keyboard command opens all, and closes all when any is open', () => {
    const all = toggledAll(new Set(), groups);
    expect([...all].sort()).toEqual(groups.map(g => g.key).sort());
    expect(toggledAll(all, groups).size).toBe(0);
    expect(toggledAll(new Set(['notes:decision']), groups).size).toBe(0);
  });
});

describe('rows fit 36 columns', () => {
  it('every summary row, and each line of an expanded item (the view wraps items within 36)', () => {
    const groups = [...needsGroups(needsYou(s, [])), ...notesGroups(s)];
    const all = groupLines(groups, new Set(groups.map(g => g.key)));
    for (const line of all.filter(l => l.kind === 'summary')) expect([...line.text].length).toBeLessThanOrEqual(ROW_WIDTH);
    for (const line of all.filter(l => l.kind === 'item')) expect([...line.text].length).toBeLessThanOrEqual(4 * ROW_WIDTH);
  });
});
