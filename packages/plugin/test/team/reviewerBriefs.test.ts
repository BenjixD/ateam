// G21 C3/C4: the lines a reviewer reads (pack rules, shipped briefs, the orchestrator's grading rules) do not contradict each other.
import { describe, expect, test } from 'vitest';
import { PACK_RULES } from '../../server/team/packRules';
import { GOAL_RULES } from '../../server/team/prompt';
import { BUILTIN_TEMPLATES } from '../../server/teams/builtin';
import { parseTemplate } from '../../server/teams/format';

const grading = (text: string) => text.slice(text.indexOf('Grading.'), text.indexOf('Amend.'));
const briefs = Object.entries(BUILTIN_TEMPLATES)
  .flatMap(([file, text]) => parseTemplate(text).template!.members.filter(m => m.kind !== 'developer' && m.checks?.length && m.kind !== 'research').map(m => [`${file}:${m.label}`, m.context ?? ''] as const));

// A line that forbids on the left, a line that demands the same thing on the right: a reviewer reading both has no way to obey.
const CONFLICTS: Array<[string, RegExp, RegExp]> = [
  ['reviewers run no tests', /you run no tests|reviewers run no tests|never a test run|never run the full suite/i, /run the full suite at most once|run only the files the PR touches|npx vitest|run the checks yourself|check you ran and saw fail|reviewer ran and saw fail|against the base commit/i],
  ['a note is a table line, never a list to report', /no list of minor notes|never tracked|counted, never tracked/i, /^(?!.*Criteria table).*(notes you report|are notes, reported|as a note\b)/i],
  ['a reviewer does not post', /you post nothing|never ask for (it to be|a) post|request no post/i, /if something must be posted|goes with pr_review|please post/i],
];

const conflicts = (lines: string[]) => CONFLICTS.flatMap(([name, forbids, demands]) =>
  lines.some(l => forbids.test(l)) ? lines.filter(l => demands.test(l)).map(l => `${name}: ${l.slice(0, 80)}`) : []);

describe('the reviewer lines agree (G21 C3)', () => {
  test('the checker flags a contradicting line', () => {
    expect(conflicts(['you run no tests', 'Running tests: run the full suite at most once'])).toHaveLength(1);
    expect(conflicts(['you post nothing', 'If something must be posted, say so'])).toHaveLength(1);
    expect(conflicts(['notes are counted, never tracked', 'grader judgements are notes you report'])).toHaveLength(1);
    expect(conflicts(['notes are counted, never tracked', 'grader judgements are notes, a verdict line in the Criteria table'])).toEqual([]);
    expect(conflicts(['you run no tests', 'grade from the coder output'])).toEqual([]);
  });

  test('three shipped reviewer briefs, the pack rules and the grading rules (GOAL_RULES and its skill mirror) have no contradiction', () => {
    expect(briefs.length).toBeGreaterThanOrEqual(3);
    for (const [name, context] of briefs) expect(context, name).toContain('you run no tests, no suite and no base worktree');
    const lines = [PACK_RULES.reviewer, ...briefs.map(([, c]) => c), grading(GOAL_RULES)].flatMap(t => t.split(/(?<=[.;])\s+|\n/));
    expect(conflicts(lines)).toEqual([]);
  });
});

describe('a team reviewer neither asks for a post nor points at pr_review (G21 C4)', () => {
  test('the pack rule says it, within the size gate', () => {
    expect(PACK_RULES.reviewer.toLowerCase()).toContain('you post nothing and request no post');
    expect(PACK_RULES.reviewer).not.toContain('pr_review');
  });
});
