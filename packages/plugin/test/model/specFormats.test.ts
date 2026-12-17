// The spec formats this team has actually written (test/fixtures/specs, copied from real team records): criteria must be found in each,
// whatever the directive looks like. The directive is the user's whole message, so it has blank lines, bullets and quotes inside quotes.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { markOf, parseSpecs, specSections } from '../../server/model/specParse';

const text = (name: string) => readFileSync(join(__dirname, '../fixtures/specs', name), 'utf8');
const only = (name: string) => {
  const specs = parseSpecs(text(name));
  expect(specs).toHaveLength(1);
  return specs[0]!;
};
const brief = (name: string) => only(name).criteria.map(c => `${c.id} ${c.check}/${c.by}`);

describe('real specs', () => {
  test('G6 of this team (v6): a directive of several messages with blank lines, bullets and a quote inside a quote; 7 criteria on their own lines', () => {
    const spec = only('G6-sidebar-v6.txt');
    expect(spec).toMatchObject({ goal: 'G6', version: 6, status: 'approved' });
    expect(brief('G6-sidebar-v6.txt')).toEqual(['C1 human/user', 'C2 human/user', 'C3 grader/approved', 'C4 grader/approved', 'C5 grader/approved', 'C6 human/user', 'C7 human/user']);
    expect(spec.criteria[0]!.text).toBe('member rows with state and stuck alert; met');
    expect(spec.criteria[5]!.quote).toBe('a list of');
    expect(spec.criteria[5]!.text).toMatch(/^a Goals section lists the team's active goals/);
    expect(spec.outcome).toMatch(/^an OpenCode TUI plugin shows an agent-teams sidebar/);
    expect(spec.signal).toMatch(/^open the orchestrator session and read the sidebar/);
    expect(spec.horizon).toBe('ongoing');
    expect(spec.nonGoals.length).toBeGreaterThan(0);
  });

  test('G5 (v1): a two-paragraph directive; 7 criteria, a draft among the user\'s', () => {
    expect(brief('G5-elicitation-v1.txt')).toEqual(['C1 signal/user', 'C2 human/user', 'C3 human/user', 'C4 grader/user', 'C5 signal/draft', 'C6 signal/user', 'C7 grader/user']);
    expect(only('G5-elicitation-v1.txt')).toMatchObject({ goal: 'G5', status: 'proposed', outcome: expect.stringMatching(/^by morning/), horizon: expect.stringMatching(/^one-off overnight loop/) });
  });

  test('a PR-reviewer team\'s G1 (v2): a directive with a bulleted list and quotes in the criteria', () => {
    expect(brief('reviewer-G1-v2.txt')).toEqual(['C1 human/user', 'C2 human/user', 'C3 grader/user', 'C4 grader/user', 'C5 grader/user', 'C6 signal/user']);
    expect(only('reviewer-G1-v2.txt').criteria[4]!.quote).toMatch(/^Categorize PRs as a matrix/);
  });

  test('a Milestone team\'s G2 (v1): a directive that pastes indented cluster output; draft criteria', () => {
    expect(brief('milestone-G2-v1.txt')).toEqual(['C1 grader/draft', 'C2 grader/draft', 'C3 human/draft']);
  });

  test('a spec text is one section, however many blank lines its directive has; a blank line after the directive still ends it', () => {
    const g6 = text('G6-sidebar-v6.txt');
    expect(specSections(g6)).toHaveLength(1);
    const sections = specSections(`${g6}\n\nSome other paragraph.\n\nSpec G7 v1 (proposed)\nDirective: "x". Signal: y.\nCriteria: C1 [human; draft] z`);
    expect(sections.map(s => s.header[1])).toEqual(['G6', 'G7']);
    expect(sections[0]!.body).not.toContain('Some other paragraph');
  });
});

describe('the other spec forms still read', () => {
  test('the one-paragraph form of the orchestrator prompt', () => {
    const [spec] = parseSpecs('Spec G1 v1 (proposed)\nDirective: "Make it fast". Why: speed -> users. Outcome: pages load in a second. Signal: the p95 number.\nCriteria (at most 7): C1 [signal; approved] p95 under 1s; how: dashboard; C2 [human; user "Make it fast"] it feels fast');
    expect(spec!.criteria.map(c => `${c.id} ${c.check}/${c.by}`)).toEqual(['C1 signal/approved', 'C2 human/user']);
  });

  test('a one-line spec (directive and signal) has no criteria and a blank line ends it', () => {
    const [spec] = parseSpecs('Spec G2 v1 (proposed)\nDirective: "Do it". Signal: it is done.\n\nUnrelated paragraph with Criteria: nothing');
    expect(spec).toMatchObject({ oneLine: true, criteria: [] });
  });
});

describe('the mark a spec puts on a criterion', () => {
  test('is the last ; clause when it starts with met, unmet, not met or partial; any other text has none', () => {
    expect(markOf('member rows with state; met')).toBe('met');
    expect(markOf('a click opens it; Met so far, must hold')).toBe('met');
    expect(markOf('x; unmet')).toBe('unmet');
    expect(markOf('x; not met: no test')).toBe('unmet');
    expect(markOf('x; partially, the click is missing')).toBe('partial');
    expect(markOf('tests met, live click pending')).toBeUndefined();
    expect(markOf('must hold for the goal popup')).toBeUndefined();
    expect(markOf('x; metrics are shown')).toBeUndefined();
  });

  test('G6 v7 of this team: C1 to C4 are met, the rest carry no mark', () => {
    expect(only('G6-sidebar-v7.txt').criteria.map(c => c.mark)).toEqual(['met', 'met', 'met', 'met', undefined, undefined, undefined]);
  });
});
