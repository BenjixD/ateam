import { describe, expect, it } from 'vitest';
import { canBlock, hasSignal, hedgeWords, parseSpecs } from '../../eval/audit/spec';

const COMPACT = `Self-improvement of the plugin.

Spec G5 v2 (proposed)
Directive: "build X on queue Y driven by notifications Z". Why: Z must not be lost -> users see each effect once. Outcome: Notifications from Z reach X through Y exactly once in effect. Signal: replay of 100 messages incl. 10 duplicates gives 100 effects, 0 lost.
Criteria (at most 7): C1 [signal; user "no notification may be handled twice"] duplicate delivery gives one effect; how: replay.spec
C2 [grader; draft] failure path retries, then dead-letters; how: read the consumer
C3 [signal: CI, approved] existing consumer tests still pass
Not (draft notes, at most 5): change the queue client; add infrastructure. Horizon: one-off. Review: PR + outcome message. Alternatives: extend the existing consumer; outbox table. Questions: Q1 Is losing a notification ever acceptable? (proposed: no)

Other context after the spec.`;

const BULLETS = `## Spec G6 v1 [approved]
- Directive: "keep it simple"
- Signal: a human reads one line
- Criteria:
  | id | text | check | how | by | quote |
  | --- | --- | --- | --- | --- | --- |
  | C1 | one line only | human | read it | user | "keep it simple" |
  | C2 | has a test | signal | npm test | draft | |
- Not: add files; change the CLI
- Horizon: ongoing`;

describe('parseSpecs', () => {
  it('reads the compact form of the orchestrator prompt', () => {
    const [spec] = parseSpecs(COMPACT);
    expect(spec).toMatchObject({ goal: 'G5', version: 2, status: 'proposed', horizon: 'one-off', review: 'PR + outcome message' });
    expect(spec!.directives).toEqual(['build X on queue Y driven by notifications Z']);
    expect(spec!.why).toEqual(['Z must not be lost', 'users see each effect once']);
    expect(spec!.signal).toMatch(/^replay of 100 messages/);
    expect(spec!.criteria.map(c => [c.id, c.check, c.by, c.quote])).toEqual([
      ['C1', 'signal', 'user', 'no notification may be handled twice'],
      ['C2', 'grader', 'draft', undefined],
      ['C3', 'signal', 'approved', undefined],
    ]);
    expect(spec!.criteria[0]).toMatchObject({ text: 'duplicate delivery gives one effect', how: 'replay.spec' });
    expect(spec!.nonGoals).toEqual(['change the queue client', 'add infrastructure']);
    expect(spec!.alternatives).toEqual(['extend the existing consumer', 'outbox table']);
    expect(spec!.questions).toEqual([{ id: 'Q1', text: 'Is losing a notification ever acceptable?', proposed: 'no' }]);
    expect(spec!.oneLine).toBe(false);
  });

  it('reads headings and a criteria table, and keeps labels inside a quote out of the structure', () => {
    const [spec] = parseSpecs(BULLETS);
    expect(spec).toMatchObject({ goal: 'G6', version: 1, status: 'approved', horizon: 'ongoing' });
    expect(spec!.criteria.map(c => [c.id, c.check, c.by, c.quote])).toEqual([['C1', 'human', 'user', 'keep it simple'], ['C2', 'signal', 'draft', undefined]]);
    const [tricky] = parseSpecs('Spec G1 v1 (proposed)\nDirective: "Signal: no. Criteria: none". Signal: a number. Criteria: C1 [grader; user "Why: because"] x');
    expect(tricky!.directives).toEqual(['Signal: no. Criteria: none']);
    expect(tricky!.signal).toBe('a number');
    expect(tricky!.criteria[0]).toMatchObject({ by: 'user', quote: 'Why: because' });
  });

  it('finds several specs and none in plain text, and ends a section at a blank line', () => {
    expect(parseSpecs(`${COMPACT}\n\n${BULLETS}`).map(s => s.goal)).toEqual(['G5', 'G6']);
    expect(parseSpecs('No spec here. The Spec is a word.')).toEqual([]);
    expect(parseSpecs(undefined)).toEqual([]);
    expect(parseSpecs(COMPACT)[0]!.raw).not.toContain('Other context');
  });

  it('knows the one-line form and which criteria can block', () => {
    const [short] = parseSpecs('Spec G7 v1 (proposed)\nDirective: "ship it". Signal: merged PR.');
    expect(short!.oneLine).toBe(true);
    const [spec] = parseSpecs(COMPACT);
    expect(spec!.criteria.map(canBlock)).toEqual([true, false, true]);
    expect(hasSignal(spec!)).toBe(true);
    expect(hasSignal(parseSpecs(BULLETS)[0]!)).toBe(true);
  });
});

describe('hedgeWords', () => {
  it('flags musings by whole word and phrase, not substrings', () => {
    expect(hedgeWords('maybe other teams will want this someday')).toEqual(['maybe', 'someday']);
    expect(hedgeWords('What  if we are Not sure, I guess')).toEqual(['what if', 'not sure', 'I guess']);
    expect(hedgeWords('no notification may be handled twice')).toEqual([]);
    expect(hedgeWords('a mighty ideal')).toEqual([]);
  });
});

describe('a directive quoted over several lines', () => {
  it('is one quote, up to the closing mark, and never over a blank line', () => {
    const text = 'Spec G1 v1 (proposed)\nDirective: "Our notifications arrive on the queue,\nwhich delivers at least\nonce. Build the consumer."\nWhy: a -> b. Outcome: o. Signal: s.\nCriteria: C1 [signal; user "handles every message\nin the queue"] c';
    const [spec] = parseSpecs(text);
    expect(spec!.directives).toEqual(['Our notifications arrive on the queue,\nwhich delivers at least\nonce. Build the consumer.']);
    expect(spec!.criteria[0]).toMatchObject({ by: 'user', quote: 'handles every message\nin the queue' });
    expect(spec!.signal).toBe('s');
  });
});
