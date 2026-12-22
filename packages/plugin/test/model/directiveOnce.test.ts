// G21 C1: a goal's directive is stored once. A follow-up sends only the user's new words; the spec refers to the directive; members still read all of it.
import { describe, expect, test } from 'vitest';
import { applyProjectUpdate, emptyProject, specTextOf, type Project, type ProjectUpdate, type Team } from '../../server/model';
import { parseSpecs } from '../../server/model/specParse';
import { projectFiles } from '../../server/team/projectFiles';

const AT = '2026-12-22T10:00:00Z';
const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
const up = (project: Project, update: ProjectUpdate) => applyProjectUpdate(project, update, AT);

// A G7-sized goal: a long directive (the user's whole message, with a quote, a Criteria: line and a blank line inside) and a spec of its own.
const WORDS = Array.from({ length: 40 }, (_, i) => `Item ${i + 1}: keep the build green, say "why" in the PR, and never print a secret.`).join(' ');
const FIRST = `${WORDS}\nCriteria: this line is the user's, not the spec's.\n\nSecond paragraph, with "inner quotes".`;
const FOLLOW = 'Also: do the cheap ones first.';
const REST = 'Why: cost -> fewer rounds. Outcome: one consistent brief. Signal: the next PRs need fewer rounds.\nCriteria: C1 [signal; approved] the directive is stored once; how: tests.\nC2 [grader; draft] reads well.\nHorizon: one-off.';
const literal = (directive: string, v: number) => `Spec G1 v${v} (proposed)\nDirective: "${directive}". ${REST}`;
const reference = (v: number) => `Spec G1 v${v} (proposed)\nDirective: "{directive}". ${REST}`;

const fresh = () => {
  const project = emptyProject();
  up(project, { add: [{ kind: 'goal', text: 'Leaner context' }] });
  return project;
};
const asTeam = (project: Project) => ({ project } as unknown as Team);
const goalFile = (project: Project) => projectFiles(asTeam(project)).find(file => file.path.endsWith('G1.md'))!.content;

describe('the directive is stored once (G21 C1)', () => {
  test('a G7-sized follow-up update is a fraction of what it was: before it re-sent the whole directive twice, now only the new words', () => {
    const before = { goal: { id: 'G1', spec: literal(`${FIRST}\n${FOLLOW}`, 2), version: 2, directive: `${FIRST}\n${FOLLOW}` } };
    const after = { goal: { id: 'G1', spec: reference(2), version: 2, directive: `{directive}\n${FOLLOW}` } };
    expect(bytes(before)).toBeGreaterThan(2 * Buffer.byteLength(FIRST));
    expect(bytes(after)).toBeLessThan(bytes(before) / 5);
    expect(bytes(after)).toBeLessThan(Buffer.byteLength(FIRST) / 2);
    console.info(`G7-sized project_update, bytes: before ${bytes(before)}, after ${bytes(after)}`);
  });

  test('the first spec sends the directive once, the spec refers to it, and members still get the whole words in the goal file and the parsed spec', () => {
    const project = fresh();
    up(project, { goal: { id: 'G1', spec: reference(1), version: 1, directive: FIRST } });
    const spec = project.goalFiles!.G1.spec!;
    expect(spec.text.split(WORDS.slice(0, 40)).length - 1).toBe(0);
    expect(spec.directive).toBe(FIRST);
    expect(specTextOf(spec)).toContain(`Directive: "${FIRST}".`);
    expect(goalFile(project)).toContain(`Directive: "${FIRST}".`);
    const parsed = parseSpecs(specTextOf(spec), spec.directive).pop()!;
    expect(parsed.directive).toContain(FIRST);
    expect(parsed.criteria.map(c => c.id)).toEqual(['C1', 'C2']);
  });

  test('a follow-up with `{directive}` and the new words appends only the new words; the next spec that just refers to it keeps them', () => {
    const project = fresh();
    up(project, { goal: { id: 'G1', spec: reference(1), version: 1, directive: FIRST } });
    up(project, { goal: { id: 'G1', spec: reference(2), version: 2, directive: `{directive}\n${FOLLOW}` } });
    expect(project.goalFiles!.G1.spec!.directive).toBe(`${FIRST}\n${FOLLOW}`);
    up(project, { goal: { id: 'G1', spec: reference(3), version: 3 } });
    const text = goalFile(project);
    expect(text).toContain(`Directive: "${FIRST}\n${FOLLOW}".`);
    expect(text.split(FOLLOW).length - 1).toBe(1);
    expect(project.goalFiles!.G1.spec!.text).not.toContain(FIRST.slice(0, 60));
  });

  test('a spec that copies the directive still works as before, and a copy is checked against the stored one', () => {
    const project = fresh();
    up(project, { goal: { id: 'G1', spec: literal(FIRST, 1), version: 1, directive: FIRST } });
    expect(specTextOf(project.goalFiles!.G1.spec!)).toBe(literal(FIRST, 1));
    expect(() => up(project, { goal: { id: 'G1', spec: literal('other words', 2), version: 2, directive: `{directive}\n${FOLLOW}` } })).toThrow('the spec must hold it exactly as given');
  });

  test('refused: a reference or an addition with nothing stored, an addition with no words; nothing is changed by a refusal', () => {
    const project = fresh();
    expect(() => up(project, { goal: { id: 'G1', spec: reference(1), version: 1 } })).toThrow('none is stored yet');
    expect(() => up(project, { goal: { id: 'G1', spec: reference(1), version: 1, directive: `{directive}\n${FOLLOW}` } })).toThrow('no directive is stored yet');
    up(project, { goal: { id: 'G1', spec: reference(1), version: 1, directive: FIRST } });
    expect(() => up(project, { goal: { id: 'G1', spec: reference(2), version: 2, directive: '{directive}' } })).toThrow('must be followed by');
    expect(() => up(project, { goal: { id: 'G1', spec: reference(2), version: 2, directive: '{directive}\n  ' } })).toThrow('must be followed by');
    expect(project.goalFiles!.G1.spec).toMatchObject({ version: 1, directive: FIRST });
  });

  test('the criteria limit counts the spec\'s own criteria, not ids inside the user\'s words, also through a reference', () => {
    const project = fresh();
    const words = Array.from({ length: 9 }, (_, i) => `C${i + 1} [signal] is the user's example`).join('; ');
    up(project, { goal: { id: 'G1', spec: reference(1), version: 1, directive: words } });
    expect(project.goalFiles!.G1.spec!.directive).toBe(words);
  });

  test('a goal whose spec was written before directive was stored (a quoted Directive: and no field) can be extended too', () => {
    const project = fresh();
    up(project, { goal: { id: 'G1', spec: literal(FIRST, 1), version: 1 } });
    expect(project.goalFiles!.G1.spec!.directive).toBeUndefined();
    up(project, { goal: { id: 'G1', spec: reference(2), version: 2, directive: `{directive}\n${FOLLOW}` } });
    expect(project.goalFiles!.G1.spec!.directive).toBe(`${FIRST}\n${FOLLOW}`);
    expect(goalFile(project)).toContain(`Directive: \"${FIRST}\n${FOLLOW}\".`);
  });
});
