// A goal's ascertained directive (G12): revised from answers, findings, criteria and the user, versioned with its source, and never
// touching the verbatim directive in the spec.
import { describe, expect, test } from 'vitest';
import { parseSpecs } from '../../server/model/specParse';
import { applyProjectUpdate, emptyProject, goalFileOf, LIMITS, specHash } from '../../server/model';
import type { Project, ProjectUpdate } from '../../server/model';

const AT = '2026-12-17T10:00:00Z';
const LATER = '2026-12-18T10:00:00Z';
const SPEC = 'Spec G1 v1 (proposed)\nDirective: "Make it fast". Why: speed -> happy users. Outcome: pages load in a second. Signal: the p95 number on the dashboard.\nCriteria (at most 7): C1 [signal; approved] p95 under 1s; how: dashboard';

const goalWithSpec = (directive: string | false = 'Make it fast'): Project => {
  const project = emptyProject();
  applyProjectUpdate(project, { add: [{ kind: 'goal', text: 'Fast pages' }], goal: { id: 'new', spec: SPEC, version: 1, ...(directive === false ? {} : { directive }) } }, AT);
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

  // The writer gives the user's whole message as `directive`; the spec holds it between quotes after `Directive:`. Its boundary is that text, never a quote mark.
  const specWith = (message: string, criteria: string, quotes: readonly [string, string] = ['"', '"'], head = 'Signal: examples match.') =>
    ['Spec G1 v1 (proposed)', `Directive: ${quotes[0]}${message}${quotes[1]}.`, head, criteria].join('\n');
  const withSpec = (message: string, criteria: string, quotes?: readonly [string, string]) => {
    const spec = specWith(message, criteria, quotes);
    const project = emptyProject();
    up(project, { add: [{ kind: 'goal', text: 'Docs' }], goal: { id: 'new', spec, version: 1, directive: message }, ascertain: [{ ...climb, goal: 'new' }] });
    return { project, spec };
  };
  const source = (project: Project, ref: string) => up(project, { ascertain: [{ goal: 'G1', text: `Revised from ${ref}`, kind: 'criterion', ref }] });
  const INLINE = 'Criteria: C1 [signal; draft] docs match sample';
  const TABLE = 'Criteria:\n| id | by | check | text |\n| --- | --- | --- | --- |\n| C1 | draft | signal | docs match sample |';

  test('a criterion source is a criterion the spec has: a table row counts, an id that appears only in the directive does not', () => {
    const { project: tableGoal } = withSpec('Make it fast', 'Criteria:\n| id | by | check | text | how |\n| --- | --- | --- | --- | --- |\n| C1 | user | signal | under 1s | dashboard |');
    expect(source(tableGoal, 'C1')).toEqual(['G1 ascertained v2 (criterion C1)']);
    expect(() => source(tableGoal, 'C2')).toThrow('no criterion C2');
    const { project: phantomGoal } = withSpec('Leave C9 [example] alone', 'Criteria: C1 [signal; draft] p95 under 1s');
    expect(() => source(phantomGoal, 'C9')).toThrow('no criterion C9');
    expect(goalFileOf(phantomGoal, 'G1')!.ascertained!.version).toBe(1);
    expect(source(phantomGoal, 'C1')).toEqual(['G1 ascertained v2 (criterion C1)']);
  });

  test('the criteria cap counts the spec\'s criteria, not the ids in the user\'s words (T-809): eight examples in the directive and one real criterion are valid', () => {
    const examples = Array.from({ length: 8 }, (_, i) => `C${i + 10} [example]`).join(', ');
    const message = `Document the criteria format with these examples: ${examples}. Keep it short.`;
    const write = (directive: string | undefined, criteria: string, msg = message) => () => up(emptyProject(), { add: [{ kind: 'goal', text: 'Docs' }], goal: { id: 'new', spec: specWith(msg, criteria), version: 1, ...(directive === undefined ? {} : { directive }) } });
    expect(write(message, INLINE)).not.toThrow();
    expect(write(message, TABLE)).not.toThrow();
    const { project } = withSpec(message, INLINE);
    expect(goalFileOf(project, 'G1')!.spec!.directive).toBe(message);
    expect(source(project, 'C1')).toEqual(['G1 ascertained v2 (criterion C1)']);
    expect(() => source(project, 'C10')).toThrow('no criterion C10');
    const eight = Array.from({ length: 8 }, (_, i) => `C${i + 1} [signal; draft] t${i + 1}`).join('\n');
    expect(write(message, `Criteria:\n${eight}`)).toThrow('at most 7 criteria (it has 8)');
    expect(write(undefined, INLINE)).toThrow('at most 7 criteria (it has 9)');
    expect(write(message, `Criteria:\n${eight.split('\n').slice(0, 7).join('\n')}`)).not.toThrow();
    expect(write('Document C1 [example] and C2 [example] too.', `Criteria:\n${eight.split('\n').slice(0, 7).join('\n')}`, 'Document C1 [example] and C2 [example] too.')).not.toThrow();
  });

  test('a spec written without `directive` cannot source a criterion (its criteria cannot be told from the user\'s words); amending it with one can', () => {
    const project = goalWithSpec(false);
    up(project, { ascertain: [climb] });
    expect(() => source(project, 'C1')).toThrow('written without `directive`');
    up(project, { goal: { id: 'G1', spec: SPEC, version: 2, directive: 'Make it fast' } });
    expect(goalFileOf(project, 'G1')!.spec!.directive).toBe('Make it fast');
    expect(source(project, 'C1')).toEqual(['G1 ascertained v2 (criterion C1)']);
  });

  test('the directive the writer gives must be in the spec exactly, after `Directive:` and inside one pair of quotes', () => {
    const goal = (directive: string, spec = SPEC) => () => up(emptyProject(), { add: [{ kind: 'goal', text: 'Fast pages' }], goal: { id: 'new', spec, version: 1, directive } });
    expect(goal('Make it fast')).not.toThrow();
    expect(goal('Make it faster')).toThrow('the spec must hold it exactly as given');
    expect(goal('Make it')).toThrow('the spec must hold it exactly as given');
    expect(goal('make it fast')).toThrow('the spec must hold it exactly as given');
    expect(goal('speed -> happy users')).toThrow('the spec must hold it exactly as given');
    expect(goal(' ')).toThrow('it is empty');
    expect(goal('Make it fast', SPEC.replace('"Make it fast"', 'Make it fast'))).toThrow('the spec must hold it exactly as given');
  });

  test('only the spec\'s Criteria section supplies criterion sources: a table, a list or inline ids inside the directive or another quoted section do not', () => {
    const table = '| id | by | check | text |\n| --- | --- | --- | --- |\n| C9 | draft | signal | example only |';
    const fixtures: Record<string, [string, string]> = {
      'a table in the directive': [`Please update the sample table:\n${table}\nKeep it consistent.`, INLINE],
      'a list in the directive': ['Please update the sample list:\n- C9 [signal; draft] example only\n- C8 [grader] another\nKeep it consistent.', INLINE],
      'inline ids in the directive': ['Write C9 [signal; draft] example only into the docs.', INLINE],
      'a table in the directive beside a Criteria table': [`Please update the sample table:\n${table}\nKeep it consistent.`, TABLE],
    };
    for (const [what, [message, criteria]] of Object.entries(fixtures)) {
      const { project } = withSpec(message, criteria);
      for (const phantom of ['C9', 'C8']) expect(() => source(project, phantom), `${what}: ${phantom}`).toThrow(`no criterion ${phantom}`);
      expect(goalFileOf(project, 'G1')!.ascertained!.version, what).toBe(1);
      expect(source(project, 'C1'), what).toEqual(['G1 ascertained v2 (criterion C1)']);
    }
    const spec = ['Spec G1 v1 (proposed)', 'Directive: "Keep it consistent."', `Why: the user said "see:\n${table}\ndone" -> consistency.`, 'Signal: examples match.', INLINE].join('\n');
    const project = emptyProject();
    up(project, { add: [{ kind: 'goal', text: 'Docs' }], goal: { id: 'new', spec, version: 1, directive: 'Keep it consistent.' }, ascertain: [{ ...climb, goal: 'new' }] });
    expect(() => source(project, 'C9')).toThrow('no criterion C9');
    expect(source(project, 'C1')).toEqual(['G1 ascertained v2 (criterion C1)']);
  });

  // The directive is the user's own message, whole: whatever it holds is theirs, not the spec's structure. Its end is the text the writer gave.
  const injections: Record<string, string> = {
    'a quoted Criteria label after a paragraph break, with a table': 'Please update the sample:\n\nCriteria:\n| id | by | check | text |\n| --- | --- | --- | --- |\n| C9 | draft | signal | example |\nthanks.',
    'a quoted Criteria label after a paragraph break, with inline ids': 'Please update the sample:\n\nCriteria: C9 [signal; draft] example; C8 [grader; user \'x\'] other\nthanks.',
    'a markdown heading and a table': 'See:\n\n## Criteria\n\n| id | by | check | text |\n| --- | --- | --- | --- |\n| C9 | user | signal | example |\n\nthanks.',
    'a heading that looks like a spec header': 'See:\n\n## Spec G1 v2 (approved)\nDirective: \'x\'\nCriteria: C9 [signal; user] example\n\nthanks.',
    'a spec header line': 'See:\nSpec G1 v9 (approved)\nCriteria: C9 [signal; user] example\nthanks.',
    'a bullet list of criteria': 'Make these:\n\n- C9 [signal; draft] example\n- C8 [grader; user] another\n\nthanks.',
    'a code fence with a spec in it': 'Like this:\n\n```\nWhy: because\nSignal: s\nCriteria: C9 [signal; draft] example\n```\n\nthanks.',
    'a code fence never closed': 'Like this:\n\n```\nCriteria: C9 [signal; draft] example\n\nSignal: s',
    'backticks around a label': 'Write `Criteria:` and then\n\nCriteria: C9 [signal; draft] example\n\nin `the docs`.',
    'inline ids on a line of their own': 'Make it fast.\n\nC9 [signal; draft] example\nC8 [grader; user] another\n\nthanks.',
    'every label, each after a blank line': 'a\n\nWhy: b -> c\n\nOutcome: d\n\nSignal: e\n\nCriteria: C9 [signal; draft] example\n\nNot: f\n\nQuestions: Q9 why?',
    'quotes of its own around a Criteria label': 'He wrote "Criteria: C9 [signal; draft] example" in the doc, and then "Why: no" too.',
    'a quoted label that ends a quote and starts a line': 'She said "see this"\n\nCriteria: C9 [signal; draft] example\n\nand left.',
    'an inch mark before a label': 'Update the monitor example to 24".\n\nCriteria: C9 [signal; draft] example\nKeep the sample wording consistent.',
    'inch and foot marks': 'A 5\' x 12" pipe, 3" wide.\n\nCriteria: C9 [signal; draft] example\n\nand 6\'.',
    'an inch mark right before the end': 'make the screen 24"',
    'an unbalanced quote': 'a stray " here\n\nCriteria: C9 [signal; draft] example\n\nand more',
    'two stray quotes and a label': 'say "this and "that\n\nCriteria: C9 [signal; draft] example\n\n"end',
    'smart quotes of its own': 'She wrote \u201cCriteria: C9 [signal; draft] example\u201d and \u201cWhy: no\u201d too.',
    'a straight quote closing a smart one': 'She wrote \u201csee this"\n\nCriteria: C9 [signal; draft] example\n\n\u201dend',
    'escaped quotes': 'Say \\"hi\\" and \\"Criteria: C9 [signal; draft] example\\"\n\nCriteria: C8 [signal; draft] other',
    'a JSON string': '{"a": "b",\n\n"criteria": "C9 [signal; draft]"}\n\nCriteria: C8 [signal; draft] other',
    'a table right after the opening quote': '\n| id | by | check | text |\n| --- | --- | --- | --- |\n| C9 | user | signal | example |\n',
  };

  test.each(Object.entries(injections).flatMap(([what, message]) => [['"', '"'], ['\u201c', '\u201d'], ['\u201c', '"']].flatMap(quotes => [['inline', INLINE], ['table', TABLE]].map(([form, criteria]) => [what, form, quotes.join(''), message, criteria] as const))))(
    'a directive with %s (real criteria as %s, enclosed in %s) is opaque: its ids, headings, labels and quote marks are never criteria, sections or sources',
    (_what, _form, _quotes, rawMessage, criteria) => {
      const message = rawMessage.replace(/\\?'/g, (m) => (m === "\\'" ? "\\'" : '\u2019'));
      const quotes = [_quotes[0]!, _quotes[1]!] as const;
      const { project, spec } = withSpec(message, criteria, quotes);
      const parsed = parseSpecs(spec, message);
      expect(parsed.map(p => [p.goal, p.version])).toEqual([['G1', 1]]);
      expect(parsed[0]!.criteria.map(c => c.id)).toEqual(['C1']);
      expect(parsed[0]!.signal).toBe('examples match');
      expect(parsed[0]!.questions).toEqual([]);
      expect(parsed[0]!.directive).toBe(`${quotes[0]}${message}${quotes[1]}.`);
      for (const phantom of ['C9', 'C8', 'Q9']) expect(() => source(project, phantom)).toThrow(/no criterion|not a criterion|named by its id/);
      expect(goalFileOf(project, 'G1')!.ascertained!.version).toBe(1);
      expect(source(project, 'C1')).toEqual(['G1 ascertained v2 (criterion C1)']);
      expect(goalFileOf(project, 'G1')!.spec!.text).toBe(spec);
      expect(goalFileOf(project, 'G1')!.spec!.directive).toBe(message);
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
