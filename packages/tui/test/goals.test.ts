import { describe, expect, it } from 'vitest';
import { goalDetail, goalDialogTitle } from '../src/goalDetail';
import { ROW_WIDTH } from '../src/format';
import { goalLabel, goalRows } from '../src/groups';
import { adaptGoal, type Goal } from '../src/snapshot';
import { snapshot } from './fixtures';

const file = (over: Record<string, unknown>) => ({ id: 'G1', text: 'T', title: 'T', status: 'active', criteria: [], questions: [], ...over });
const g6 = file({
  id: 'G6',
  text: "G6: an agent-teams sidebar in the orchestrator's OpenCode session shows the team at a glance",
  title: "G6: an agent-teams sidebar in the orchestrator's OpenCode session shows the team at a glance",
  specVersion: 6,
  specState: 'approved',
  spec: {
    directive: '"itd be great if we have a list of goals as well in the sidebar"',
    why: 'the user watches the team from the sidebar -> wants the goals beside it -> a click is quicker than a command',
    outcome: 'a sidebar in the orchestrator session shows the team at a glance',
    signal: 'the user looks at the live sidebar',
    not: 'a place to edit goals; polling GitHub every minute',
    assumed: 'the sidebar stays about 36 columns wide',
    horizon: 'this week',
    review: 'both reviewers',
    alternatives: 'a slash command that prints the goals',
  },
  criteria: [
    { id: 'C1', kind: 'human', by: 'user', status: 'met', quote: '"a list of goals as well in the sidebar"', how: 'render test, then the user looks', text: 'member rows with state and stuck alert, and a long tail of words that cannot fit in a sidebar row at all' },
    { id: 'C2', kind: 'grader', by: 'approved', text: 'open PRs with checks and reviews' },
    { id: 'C3', by: 'draft', text: 'not judged yet' },
  ],
  questions: [
    { id: 'Q1', key: 'dialog-or-list', text: 'Should done goals show?', proposed: 'no', status: 'open' },
    { id: 'Q2', key: 'x', text: 'Asked one', proposed: 'yes', status: 'asked' },
    { id: 'Q3', key: 'y', text: 'Old question', proposed: 'yes', status: 'answered', answer: 'yes' },
  ],
});
const g7 = file({ id: 'G7', text: 'Faster evals', title: 'Faster evals', specVersion: 1, specState: 'proposed' });
const g5 = file({ id: 'G5', text: 'The overnight loop', title: 'The overnight loop', status: 'done', doneAt: '2026-12-16T00:00:00.000Z', specVersion: 3, specState: 'approved', criteria: [{ id: 'C1', by: 'user', text: 'x' }] });

const rows = (goals: unknown[]) => goalRows(snapshot({ goals })).map(l => l.text);
const goal = (raw: unknown): Goal => adaptGoal(raw as any);

describe('Goals: the sidebar rows', () => {
  it('one row per active goal with its id, title, spec version and approved or proposed mark, never a list under it', () => {
    const out = rows([g6, g7]);
    expect(out).toHaveLength(2);
    expect(out[0].startsWith('› G6 agent-teams sidebar')).toBe(true);
    expect(out[0].endsWith(' v6 ✓')).toBe(true);
    expect(out[1]).toBe('› G7 Faster evals v1 ?');
    for (const row of out) expect([...row].length).toBeLessThanOrEqual(ROW_WIDTH);
  });
  it('has no dropdown: a row stays one line whatever the goal holds, and carries the goal id to open', () => {
    const lines = goalRows(snapshot({ goals: [g6] }));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ kind: 'summary', key: 'goals:G6' });
    expect(lines[0].text).not.toMatch(/^[▶▼]/);
  });
  it('leaves done goals out, and there are no rows when no goal is active', () => {
    expect(rows([g6, g5, g7]).map(l => l.slice(2, 4))).toEqual(['G6', 'G7']);
    expect(rows([g5])).toEqual([]);
    expect(rows([])).toEqual([]);
  });
  it('shows a goal without a spec as its id and title, and a spec without a state as its version', () => {
    expect(rows([file({ id: 'G1', title: 'Old goal' })])).toEqual(['› G1 Old goal']);
    expect(rows([file({ id: 'G2', title: 'T', specVersion: 2 })])).toEqual(['› G2 T v2']);
  });
  it('never cuts the id or the version for a long title', () => {
    const row = goalLabel({ id: 'G12', title: 'x'.repeat(200), status: 'active', spec: { version: 10, state: 'proposed' }, criteria: [], questions: [] });
    expect(row.startsWith('G12 xxx')).toBe(true);
    expect(row.endsWith('… v10 ?')).toBe(true);
    expect([...row].length).toBeLessThanOrEqual(ROW_WIDTH - 2);
  });
});

describe('Goals: the dialog a click opens', () => {
  const lines = goalDetail(goal(g6));
  const headings = lines.filter(l => l.kind === 'heading').map(l => l.text);

  it('has a title line with the id, spec version and state, and the goal status', () => {
    expect(goalDialogTitle(goal(g6))).toBe('G6 · spec v6 approved · active');
    expect(goalDialogTitle(goal(g7))).toBe('G7 · spec v1 proposed · active');
  });
  it('describes the whole goal: directive, why, outcome, signal, criteria, not, assumed, horizon, review, open questions, in that order', () => {
    expect(headings).toEqual(['Directive', 'Why', 'Outcome', 'Signal', 'Criteria (3)', 'Not', 'Assumed', 'Horizon', 'Review', 'Alternatives', 'Open questions (2)']);
    const text = lines.map(l => l.text).join('\n');
    expect(text).toContain('itd be great if we have a list of goals');
    expect(text).toContain('the user watches the team from the sidebar -> wants the goals beside it -> a click is quicker than a command');
    expect(text).toContain('a place to edit goals; polling GitHub every minute');
    expect(text).toContain('a slash command that prints the goals');
    expect(text).toContain('the sidebar stays about 36 columns wide');
  });
  it('shows the verbatim directive and the ascertained one with its implied concepts and the source of each version; a goal without one shows the single Directive as before', () => {
    const ascertained = goal({
      ...g6,
      ascertained: {
        version: 2, text: 'Goals beside the team, each opening to its whole spec', implied: ['read-only'],
        revisions: [
          { version: 1, at: '2026-12-17T08:00:00.000Z', kind: 'climb', note: 'first draft' },
          { version: 2, at: '2026-12-18T09:00:00.000Z', kind: 'answer', ref: 'Q1', note: 'about ten goals', quote: 'a click opens it' },
        ],
      },
    });
    const out = goalDetail(ascertained);
    expect(out.filter(l => l.kind === 'heading').map(l => l.text).slice(0, 4)).toEqual(['Directive (verbatim)', 'Directive (ascertained v2)', 'Ascertained versions', 'Why']);
    const text = out.map(l => l.text);
    expect(text[text.indexOf('Directive (verbatim)') + 1]).toBe('"itd be great if we have a list of goals as well in the sidebar"');
    expect(text).toContain('Goals beside the team, each opening to its whole spec');
    expect(text).toContain('   implies: read-only');
    expect(text).toContain('v1 2026-12-17 climb: first draft');
    expect(text).toContain('v2 2026-12-18 answer Q1: about ten goals (user: a click opens it)');
    expect(headings).toContain('Directive');
    expect(goal(g6).ascertained).toBeUndefined();
  });
  it('a revision waiting for the user shows apart, as not in force, with its source; a first draft that waits shows too', () => {
    const waiting = { text: 'Goals beside the team, read-only', implied: ['no editing'], kind: 'user', quote: 'just a view', at: '2026-12-18T10:00:00.000Z' };
    const withVersion = goalDetail(goal({ ...g6, ascertained: { version: 1, text: 'Goals beside the team', implied: [], revisions: [{ version: 1, at: '2026-12-17T08:00:00.000Z', kind: 'climb', note: 'first draft' }] }, ascertainedPending: waiting }));
    const text = withVersion.map(l => l.text);
    expect(withVersion.filter(l => l.kind === 'heading').map(l => l.text)).toContain('Ascertained directive: waiting for your yes (not in force)');
    expect(text).toContain('Goals beside the team, read-only');
    expect(text).toContain('   implies: no editing');
    expect(text).toContain('proposed 2026-12-18 from user (user: just a view)');
    expect(text).toContain('Directive (ascertained v1)');
    const first = goalDetail(goal({ ...g6, ascertainedPending: { ...waiting, kind: 'climb', quote: undefined } }));
    expect(first.filter(l => l.kind === 'heading').map(l => l.text)).toEqual(expect.arrayContaining(['Directive', 'Ascertained directive: waiting for your yes (not in force)']));
    expect(first.map(l => l.text)).toContain('proposed 2026-12-18 from climb');
    expect(goalDetail(goal(g6)).map(l => l.text).join('\n')).not.toContain('waiting for your yes');
  });
  it('lists every criterion in full with its kind, by and status, and its how and the user\'s words under it', () => {
    const text = lines.map(l => l.text);
    expect(text).toContain('C1 [human, user, met] member rows with state and stuck alert, and a long tail of words that cannot fit in a sidebar row at all');
    expect(text).toContain('   how: render test, then the user looks');
    expect(text).toContain('   user: "a list of goals as well in the sidebar"');
    expect(text).toContain('C2 [grader, approved] open PRs with checks and reviews');
    expect(text).toContain('C3 [draft] not judged yet');
  });
  it('lists the open and asked questions with what is proposed, and not the answered ones', () => {
    const text = lines.map(l => l.text);
    expect(text).toContain('Q1 Should done goals show? Proposed: no');
    expect(text).toContain('Q2 (asked) Asked one Proposed: yes');
    expect(text.join('\n')).not.toContain('Old question');
  });
  it('leaves out a part the goal does not have, and says so when there is no spec at all', () => {
    expect(goalDetail(goal(g7)).filter(l => l.kind === 'heading')).toEqual([]);
    expect(goalDetail(goal(file({ id: 'G9', title: 'Bare' }))).map(l => l.text)).toEqual(['Bare', 'No spec text is recorded for this goal yet.']);
    expect(goalDetail(goal(file({ specVersion: 1, spec: { why: 'because' }, criteria: [{ id: 'C1', by: 'user', text: 'a' }] }))).filter(l => l.kind === 'heading').map(l => l.text)).toEqual(['Why', 'Criteria (1)']);
  });
  it('reads a file without a spec section or questions without failing', () => {
    const { questions: _q, ...bare } = file({ specVersion: 2, specState: 'approved', criteria: [{ id: 'C1', kind: 'signal', by: 'approved', text: 'cut…' }] });
    const old = goal(bare);
    expect(old.questions).toEqual([]);
    expect(goalDetail(old).map(l => l.text)).toContain('C1 [signal, approved] cut…');
  });
});
