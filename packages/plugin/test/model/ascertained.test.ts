// A goal's ascertained directive (G12): revised from answers, findings, criteria and the user, versioned with its source, and never
// touching the verbatim directive in the spec.
import { describe, expect, test } from 'vitest';
import { parseSpecs } from '../../server/model/specParse';
import { applyProjectUpdate, emptyProject, goalFileOf, LIMITS, specHash } from '../../server/model';
import type { Project, ProjectUpdate } from '../../server/model';

const AT = '2026-12-17T10:00:00Z';
const LATER = '2026-12-18T10:00:00Z';
const SPEC = 'Spec G1 v1 (proposed)\nDirective: "Make it fast". Why: speed -> happy users. Outcome: pages load in a second. Signal: the p95 number on the dashboard.\nCriteria (at most 7): C1 [signal; approved] p95 under 1s; how: dashboard';

const goalWithSpec = (): Project => {
  const project = emptyProject();
  applyProjectUpdate(project, { add: [{ kind: 'goal', text: 'Fast pages' }], goal: { id: 'new', spec: SPEC, version: 1 } }, AT);
  return project;
};
const up = (project: Project, update: ProjectUpdate, at = AT) => applyProjectUpdate(project, update, at);
const climb = { goal: 'G1', text: 'Pages that feel fast to the user (assumed)', implied: ['perceived speed, not only p95'], kind: 'climb' as const };

function answered(project: Project) {
  up(project, { ask: [{ goal: 'G1', key: 'scale', text: 'How many users?', proposed: 'a thousand', cost: 'med' }] });
  up(project, { asked: [{ goal: 'G1', key: 'scale' }] });
  up(project, { close: [{ goal: 'G1', key: 'scale', status: 'answered', answer: 'millions', quote: 'millions of them' }] });
}

describe('ascertain', () => {
  test('the first draft comes with the spec in one call ("new" names the goal added in it); it is version 1 with its source', () => {
    const project = emptyProject();
    const did = up(project, { add: [{ kind: 'goal', text: 'Fast pages' }], goal: { id: 'new', spec: SPEC, version: 1 }, ascertain: [{ ...climb, goal: 'new' }] });
    expect(did).toContain('G1 ascertained v1 (climb)');
    expect(goalFileOf(project, 'G1')!.ascertained).toEqual({
      text: climb.text, implied: climb.implied, version: 1, updatedAt: AT,
      revisions: [{ version: 1, at: AT, kind: 'climb', note: 'first draft' }],
    });
  });

  test('a revision from an answer, a finding, a criterion and the user is a new version that names its source', () => {
    const project = goalWithSpec();
    up(project, { ascertain: [climb] });
    answered(project);
    up(project, { ascertain: [{ goal: 'G1', text: 'Fast for millions of users', kind: 'answer', ref: 'q1', note: 'scale is millions' }] }, LATER);
    up(project, { ascertain: [{ goal: 'G1', text: 'Fast for millions of users, mobile first', implied: ['mobile networks'], kind: 'finding', ref: 'researcher T-4' }] }, LATER);
    up(project, { ascertain: [{ goal: 'G1', text: 'Fast for millions, mobile first, measured at p95', kind: 'criterion', ref: 'c1' }] }, LATER);
    up(project, { ascertain: [{ goal: 'G1', text: 'Fast for millions of users', kind: 'user', quote: 'no, not mobile first' }] }, LATER);
    const a = goalFileOf(project, 'G1')!.ascertained!;
    expect(a.version).toBe(5);
    expect(a.text).toBe('Fast for millions of users');
    expect(a.revisions.map(r => [r.version, r.kind, r.ref, r.quote])).toEqual([
      [1, 'climb', undefined, undefined], [2, 'answer', 'Q1', undefined], [3, 'finding', 'researcher T-4', undefined], [4, 'criterion', 'C1', undefined], [5, 'user', undefined, 'no, not mobile first'],
    ]);
    expect(a.revisions[1]).toMatchObject({ at: LATER, note: 'scale is millions' });
  });

  test('implied concepts left out of a revision stay; an empty list clears them', () => {
    const project = goalWithSpec();
    up(project, { ascertain: [climb] });
    up(project, { ascertain: [{ goal: 'G1', text: 'Fast, for everyone', kind: 'finding', ref: 'researcher' }] });
    expect(goalFileOf(project, 'G1')!.ascertained!.implied).toEqual(climb.implied);
    up(project, { ascertain: [{ goal: 'G1', text: 'Fast, for everyone', implied: [], kind: 'finding', ref: 'researcher' }] });
    expect(goalFileOf(project, 'G1')!.ascertained).toMatchObject({ version: 3, implied: [] });
  });

  test('a revision never changes the verbatim directive: the spec text, its version, its hash and its log are the same', () => {
    const project = goalWithSpec();
    const before = structuredClone(goalFileOf(project, 'G1')!.spec);
    up(project, { ascertain: [climb] });
    answered(project);
    const spec = structuredClone(goalFileOf(project, 'G1')!.spec);
    up(project, { ascertain: [{ goal: 'G1', text: 'Something else entirely', kind: 'answer', ref: 'Q1' }] });
    expect(goalFileOf(project, 'G1')!.spec).toEqual(spec);
    expect(goalFileOf(project, 'G1')!.spec).toEqual(before);
    expect(specHash(goalFileOf(project, 'G1')!.spec!.text)).toBe(specHash(SPEC));
  });

  test('the same text again is not a revision, so a repeated call ends in the same state; a first draft sent twice too', () => {
    const project = goalWithSpec();
    up(project, { ascertain: [climb] });
    const once = structuredClone(project.goalFiles);
    expect(up(project, { ascertain: [climb] })).toEqual(['G1 ascertained v1 already current']);
    expect(project.goalFiles).toEqual(once);
  });

  test('a source is checked against the goal\'s records', () => {
    const project = goalWithSpec();
    expect(() => up(project, { ascertain: [{ goal: 'G1', text: 'x', kind: 'answer', ref: 'Q1' }] })).toThrow('there is no ascertained directive yet');
    up(project, { ascertain: [climb] });
    expect(() => up(project, { ascertain: [{ ...climb, text: 'other' }] })).toThrow('the first draft is there already (v1)');
    expect(() => up(project, { ascertain: [{ goal: 'G1', text: 'x', kind: 'answer' }] })).toThrow('an answer names its question');
    expect(() => up(project, { ascertain: [{ goal: 'G1', text: 'x', kind: 'answer', ref: 'Q9' }] })).toThrow('no question Q9');
    up(project, { ask: [{ goal: 'G1', key: 'scale', text: 'How many users?', proposed: 'a thousand', cost: 'med' }] });
    expect(() => up(project, { ascertain: [{ goal: 'G1', text: 'x', kind: 'answer', ref: 'Q1' }] })).toThrow('Q1 is open, not answered');
    expect(() => up(project, { ascertain: [{ goal: 'G1', text: 'x', kind: 'criterion', ref: 'C4' }] })).toThrow('no criterion C4');
    expect(() => up(project, { ascertain: [{ goal: 'G1', text: 'x', kind: 'criterion', ref: 'p95' }] })).toThrow('named by its id');
    expect(() => up(project, { ascertain: [{ goal: 'G1', text: 'x', kind: 'research' }] })).toThrow('names where it came from');
    expect(() => up(project, { ascertain: [{ goal: 'G1', text: 'x', kind: 'user' }] })).toThrow("quote (the user's own words)");
    expect(() => up(project, { ascertain: [{ goal: 'G9', text: 'x', kind: 'climb' }] })).toThrow('no goal G9');
    expect(goalFileOf(project, 'G1')!.ascertained!.version).toBe(1);
  });

  test('a criterion source is a criterion the spec parser reads: a table row counts, an id that appears only in the directive does not', () => {
    const table = 'Spec G1 v1 (proposed)\nDirective: "Make it fast". Signal: p95.\nCriteria:\n| id | by | check | text | how |\n| --- | --- | --- | --- | --- |\n| C1 | user | signal | under 1s | dashboard |';
    const phantom = 'Spec G1 v1 (proposed)\nDirective: "Leave C9 [example] alone". Signal: p95.\nCriteria: C1 [signal; draft] p95 under 1s';
    const withSpec = (spec: string) => {
      const project = emptyProject();
      up(project, { add: [{ kind: 'goal', text: 'Fast pages' }], goal: { id: 'new', spec, version: 1 }, ascertain: [{ ...climb, goal: 'new' }] });
      return project;
    };
    const tableGoal = withSpec(table);
    expect(up(tableGoal, { ascertain: [{ goal: 'G1', text: 'Refined', kind: 'criterion', ref: 'C1' }] })).toEqual(['G1 ascertained v2 (criterion C1)']);
    expect(() => up(tableGoal, { ascertain: [{ goal: 'G1', text: 'Refined again', kind: 'criterion', ref: 'C2' }] })).toThrow('no criterion C2');
    const phantomGoal = withSpec(phantom);
    expect(() => up(phantomGoal, { ascertain: [{ goal: 'G1', text: 'Refined', kind: 'criterion', ref: 'C9' }] })).toThrow('no criterion C9');
    expect(goalFileOf(phantomGoal, 'G1')!.ascertained!.version).toBe(1);
    expect(up(phantomGoal, { ascertain: [{ goal: 'G1', text: 'Refined', kind: 'criterion', ref: 'C1' }] })).toEqual(['G1 ascertained v2 (criterion C1)']);
  });

  test('only the spec\'s Criteria section supplies criterion sources: a table, a list or inline ids inside the directive or another quoted section do not', () => {
    const table = ['| id | by | check | text |', '| --- | --- | --- | --- |', '| C9 | draft | signal | example only |'];
    const fixtures: Record<string, string> = {
      'a table in the directive': ['Spec G1 v1 (proposed)', 'Directive: "Please update the sample table:', ...table, 'Keep it consistent."', 'Signal: examples match.', 'Criteria: C1 [signal; draft] docs match sample'].join('\n'),
      'a list in the directive': ['Spec G1 v1 (proposed)', 'Directive: "Please update the sample list:', '- C9 [signal; draft] example only', '- C8 [grader] another', 'Keep it consistent."', 'Signal: examples match.', 'Criteria: C1 [signal; draft] docs match sample'].join('\n'),
      'inline ids in the directive': ['Spec G1 v1 (proposed)', 'Directive: "Write C9 [signal; draft] example only into the docs."', 'Signal: examples match.', 'Criteria: C1 [signal; draft] docs match sample'].join('\n'),
      'a table in a quote of another section': ['Spec G1 v1 (proposed)', 'Directive: "Keep it consistent."', 'Why: the user said "see:', ...table, 'done" -> consistency.', 'Signal: examples match.', 'Criteria: C1 [signal; draft] docs match sample'].join('\n'),
      'a table in the directive beside a Criteria table': ['Spec G1 v1 (proposed)', 'Directive: "Please update the sample table:', ...table, 'Keep it consistent."', 'Signal: examples match.', 'Criteria:', '| id | by | check | text |', '| --- | --- | --- | --- |', '| C1 | draft | signal | docs match sample |'].join('\n'),
    };
    for (const [what, spec] of Object.entries(fixtures)) {
      const project = emptyProject();
      up(project, { add: [{ kind: 'goal', text: 'Docs' }], goal: { id: 'new', spec, version: 1 }, ascertain: [{ ...climb, goal: 'new' }] });
      for (const phantom of ['C9', 'C8']) {
        expect(() => up(project, { ascertain: [{ goal: 'G1', text: `Revised from ${phantom}`, kind: 'criterion', ref: phantom }] }), `${what}: ${phantom}`).toThrow(`no criterion ${phantom}`);
      }
      expect(goalFileOf(project, 'G1')!.ascertained!.version, what).toBe(1);
      expect(up(project, { ascertain: [{ goal: 'G1', text: 'Revised', kind: 'criterion', ref: 'C1' }] }), what).toEqual(['G1 ascertained v2 (criterion C1)']);
    }
  });

  // The directive is the user's own message, whole: whatever it holds (paragraph breaks, labels, tables, ...) is theirs, not the spec's structure.
  const injections: Record<string, string> = {
    'a quoted Criteria label after a paragraph break, with a table': 'Please update the sample:\n\nCriteria:\n| id | by | check | text |\n| --- | --- | --- | --- |\n| C9 | draft | signal | example |\nthanks.',
    'a quoted Criteria label after a paragraph break, with inline ids': 'Please update the sample:\n\nCriteria: C9 [signal; draft] example; C8 [grader; user \'x\'] other\nthanks.',
    'a markdown heading and a table': 'See:\n\n## Criteria\n\n| id | by | check | text |\n| --- | --- | --- | --- |\n| C9 | user | signal | example |\n\nthanks.',
    'a heading that looks like a spec header': 'See:\n\n## Spec G1 v2 (approved)\nDirective: \'x\'\nCriteria: C9 [signal; user] example\n\nthanks.',
    'a spec header line': 'See:\nSpec G1 v9 (approved)\nCriteria: C9 [signal; user] example\nthanks.',
    'a bullet list of criteria': 'Make these:\n\n- C9 [signal; draft] example\n- C8 [grader; user] another\n\nthanks.',
    'a code fence with a spec in it': 'Like this:\n\n```\nWhy: because\nSignal: s\nCriteria: C9 [signal; draft] example\n```\n\nthanks.',
    'inline ids on a line of their own': 'Make it fast.\n\nC9 [signal; draft] example\nC8 [grader; user] another\n\nthanks.',
    'every label, each after a blank line': 'a\n\nWhy: b -> c\n\nOutcome: d\n\nSignal: e\n\nCriteria: C9 [signal; draft] example\n\nNot: f\n\nQuestions: Q9 why?',
    'quotes of its own around a Criteria label': 'He wrote "Criteria: C9 [signal; draft] example" in the doc, and then "Why: no" too.',
    'a quoted label that ends a quote and starts a line': 'She said "see this"\n\nCriteria: C9 [signal; draft] example\n\nand left.',
    'a table right after the opening quote': '\n| id | by | check | text |\n| --- | --- | --- | --- |\n| C9 | user | signal | example |\n',
  };
  const realCriteria: Record<string, string> = {
    inline: 'Criteria: C1 [signal; draft] docs match sample',
    table: 'Criteria:\n| id | by | check | text |\n| --- | --- | --- | --- |\n| C1 | draft | signal | docs match sample |',
  };

  test.each(Object.entries(injections).flatMap(([what, directive]) => Object.entries(realCriteria).map(([form, criteria]) => [what, form, directive, criteria] as const)))(
    'a directive with %s (real criteria as %s) is opaque: its ids, headings and labels are never criteria, sections or sources',
    (_what, _form, directive, criteria) => {
      for (const quotes of [['"', '"'], ['\u201c', '\u201d']] as const) {
        const spec = ['Spec G1 v1 (proposed)', `Directive: ${quotes[0]}${directive.replace(/\\?'/g, '\u2019')}${quotes[1]}.`, 'Signal: examples match.', criteria].join('\n');
        const parsed = parseSpecs(spec);
        expect(parsed.map(p => [p.goal, p.version])).toEqual([['G1', 1]]);
        expect(parsed[0]!.criteria.map(c => c.id)).toEqual(['C1']);
        expect(parsed[0]!.signal).toBe('examples match');
        expect(parsed[0]!.questions).toEqual([]);
        const project = emptyProject();
        up(project, { add: [{ kind: 'goal', text: 'Docs' }], goal: { id: 'new', spec, version: 1 }, ascertain: [{ ...climb, goal: 'new' }] });
        for (const phantom of ['C9', 'C8']) {
          expect(() => up(project, { ascertain: [{ goal: 'G1', text: `from ${phantom}`, kind: 'criterion', ref: phantom }] })).toThrow(`no criterion ${phantom}`);
        }
        expect(goalFileOf(project, 'G1')!.ascertained!.version).toBe(1);
        expect(up(project, { ascertain: [{ goal: 'G1', text: 'Revised', kind: 'criterion', ref: 'C1' }] })).toEqual(['G1 ascertained v2 (criterion C1)']);
        expect(goalFileOf(project, 'G1')!.spec!.text).toBe(spec);
      }
    },
  );

  test('size limits: 1,500 characters of text, 7 implied concepts of 120 characters, the last 20 versions kept', () => {
    const project = goalWithSpec();
    expect(() => up(project, { ascertain: [{ ...climb, text: 'x'.repeat(LIMITS.ascertained + 1) }] })).toThrow('at most 1500 characters');
    expect(() => up(project, { ascertain: [{ ...climb, implied: Array.from({ length: 8 }, (_, i) => `c${i}`) }] })).toThrow('at most 7 implied concepts');
    expect(() => up(project, { ascertain: [{ ...climb, implied: ['y'.repeat(121)] }] })).toThrow('at most 120 characters');
    up(project, { ascertain: [climb] });
    for (let i = 0; i < 24; i++) up(project, { ascertain: [{ goal: 'G1', text: `understanding ${i}`, kind: 'finding', ref: 'researcher' }] });
    const a = goalFileOf(project, 'G1')!.ascertained!;
    expect(a.version).toBe(25);
    expect(a.revisions.map(r => r.version)).toEqual(Array.from({ length: 20 }, (_, i) => i + 6));
  });

  test('a goal can carry an ascertained directive before it has a spec; removing the goal removes it', () => {
    const project = emptyProject();
    up(project, { add: [{ kind: 'goal', text: 'Fast pages' }], ascertain: [{ ...climb, goal: 'new' }] });
    expect(goalFileOf(project, 'G1')!.spec).toBeUndefined();
    expect(() => up(project, { ascertain: [{ goal: 'G1', text: 'x', kind: 'criterion', ref: 'C1' }] })).toThrow('no criterion C1');
    up(project, { remove: ['G1'] });
    expect(goalFileOf(project, 'G1')).toBeUndefined();
  });

  test('a spec with no ascertained directive loads as before: no field is added by reading or by amending the spec', () => {
    const project = goalWithSpec();
    up(project, { goal: { id: 'G1', spec: `${SPEC}\nmore`, version: 2 } });
    expect(Object.keys(goalFileOf(project, 'G1')!).sort()).toEqual(['questions', 'spec']);
  });
});
