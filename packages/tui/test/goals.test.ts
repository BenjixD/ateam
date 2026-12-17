import { describe, expect, it } from 'vitest';
import { goalLabel, goalsGroups, groupLines, toggled, toggledAll } from '../src/groups';
import { ROW_WIDTH } from '../src/format';
import { snapshot } from './fixtures';

const g6 = {
  id: 'G6',
  title: "G6: an agent-teams sidebar in the orchestrator's OpenCode session shows the team at a glance",
  status: 'active',
  spec: { version: 6, state: 'approved' },
  criteria: [
    { id: 'C1', kind: 'human', by: 'user', text: 'member rows with state and stuck alert, and a long tail of words that cannot fit', verdict: 'met' },
    { id: 'C2', kind: 'grader', by: 'approved', text: 'open PRs with checks and reviews', verdict: 'unmet' },
    { id: 'C3', kind: 'grader', by: 'approved', text: 'not judged yet' },
  ],
};
const g7 = { id: 'G7', title: 'Faster evals', status: 'active', spec: { version: 1, state: 'proposed' }, criteria: [] };
const g5 = { id: 'G5', title: 'The overnight loop', status: 'done', spec: { version: 3, state: 'approved' }, criteria: [{ id: 'C1', text: 'x', verdict: 'met' }] };

const lines = (goals: unknown[], open: string[] = []) => groupLines(goalsGroups(snapshot({ goals })), new Set(open)).map(l => l.text);

describe('Goals: collapsed', () => {
  it('one row per active goal with its id, title, spec version and approved or proposed mark', () => {
    expect(lines([g6, g7])[1]).toBe('▶ G7 Faster evals v1 ?');
    const row = lines([g6])[0];
    expect(row.startsWith('▶ G6 agent-teams sidebar')).toBe(true);
    expect(row.endsWith(' v6 ✓')).toBe(true);
    expect([...row].length).toBeLessThanOrEqual(ROW_WIDTH);
  });
  it('leaves done goals out, and there are no rows when no goal is active', () => {
    expect(lines([g6, g5, g7]).map(l => l.slice(2, 4))).toEqual(['G6', 'G7']);
    expect(lines([g5])).toEqual([]);
    expect(lines([])).toEqual([]);
  });
  it('is a goal that is only an id and a text (the file before the new fields) active, without a version', () => {
    expect(lines([{ id: 'G1', text: 'Old goal' }])).toEqual(['▶ G1 Old goal']);
  });
  it('never cuts the id or the version for a long title', () => {
    const row = goalLabel({ id: 'G12', title: 'x'.repeat(200), status: 'active', spec: { version: 10, state: 'proposed' }, criteria: [] });
    expect(row.startsWith('G12 xxx')).toBe(true);
    expect(row.endsWith('… v10 ?')).toBe(true);
    expect([...row].length).toBeLessThanOrEqual(ROW_WIDTH - 2);
  });
});

describe('Goals: expanded', () => {
  it('shows the criteria of the opened goal, a line each, with the verdict mark when there is one', () => {
    const out = lines([g6, g7], ['goals:G6']);
    expect(out[0]).toMatch(/^▼ G6 /);
    expect(out.slice(1, 4)).toEqual(['  C1 ✓ member rows with state and s…', '  C2 ✗ open PRs with checks and rev…', '  C3 · not judged yet']);
    expect(out[4]).toBe('▶ G7 Faster evals v1 ?');
    for (const line of out) expect([...line].length).toBeLessThanOrEqual(ROW_WIDTH);
  });
  it('opens on a click and closes on the second click, per goal', () => {
    const groups = goalsGroups(snapshot({ goals: [g6, g7] }));
    let open = toggled(new Set(), 'goals:G6');
    expect(groupLines(groups, open).filter(l => l.kind === 'item')).toHaveLength(3);
    open = toggled(open, 'goals:G7');
    expect(groupLines(groups, open).filter(l => l.kind === 'item')).toHaveLength(3);
    open = toggled(open, 'goals:G6');
    expect(groupLines(groups, open).map(l => l.text)).toEqual([expect.stringMatching(/^▶ G6/), '▼ G7 Faster evals v1 ?']);
  });
  it('the keyboard toggle opens all goals and closes them again', () => {
    const groups = goalsGroups(snapshot({ goals: [g6, g7] }));
    expect(toggledAll(new Set(), groups).size).toBe(2);
    expect(toggledAll(toggledAll(new Set(), groups), groups).size).toBe(0);
  });
});
