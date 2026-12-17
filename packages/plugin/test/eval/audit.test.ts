import { describe, expect, it } from 'vitest';
import {
  auditQuotes, climbMissesBetween, capViolations, criterionStreaks, eventsOf, gradedRounds, isPlainYes, loggedClimbMisses, parseCriteriaTables, problemsOf, reactionLabels, reviewRounds,
  specAcceptance, userMessages, verifyQuote, type Review, type TaskLite, type TimelineLike,
} from '../../eval/audit/audit';
import { parseSpecs } from '../../eval/audit/spec';
import { THRESHOLDS, latestSpecs, specdDirectives, taggedFindings, tally, unverifiableGoals } from '../../eval/audit/tally';
import { taskOf } from '../../eval/audit/data';

const ASK = 'Build X on queue Y driven by notifications Z.  No notification may be handled twice.';
const spec = (goal: string, version: number, extra = '', outcome = 'Z reaches X once', signal = 'replay gives 100 effects') =>
  `Spec ${goal} v${version} (proposed)\nDirective: "Build X on queue Y". Outcome: ${outcome}. Signal: ${signal}.\nCriteria: C1 [signal; user "No notification may be handled twice"] one effect${extra}; how: replay.spec`;

describe('verifyQuote', () => {
  it('is exact up to whitespace, flags near matches, and misses the rest', () => {
    expect(verifyQuote('handled twice', [ASK])).toBe('verbatim');
    expect(verifyQuote('on queue Y driven   by notifications Z.', [ASK])).toBe('verbatim');
    expect(verifyQuote('no notification may be handled twice', [ASK])).toBe('near');
    expect(verifyQuote('no notification may be handled twice!', [ASK])).toBe('near');
    expect(verifyQuote('each notification once', [ASK])).toBe('missing');
    expect(verifyQuote('', [ASK])).toBe('none');
  });
});

describe('auditQuotes', () => {
  it('passes a verbatim directive and criterion quote, and fails an invented one', () => {
    const ok = auditQuotes(parseSpecs(spec('G1', 1)), [ASK]);
    expect(ok.map(f => [f.kind, f.status])).toEqual([['directive', 'verbatim'], ['criterion', 'verbatim']]);
    expect(problemsOf(ok)).toEqual([]);
    const bad = auditQuotes(parseSpecs('Spec G2 v1 (proposed)\nDirective: "Build X". Signal: s.\nCriteria: C1 [grader; user "every effect is logged"] x'), [ASK]);
    expect(problemsOf(bad)).toEqual([{ level: 'error', text: 'G2 C1: quote is not in any user message: "every effect is logged"' }]);
  });

  it('puts no size cap on a directive or a quote (GOAL_RULES: only the hand-over excerpt is cut)', () => {
    const long = `Build X on queue Y. ${'No notification may be handled twice. '.repeat(20)}`.trim();
    const text = `Spec G9 v1 (proposed)\nDirective: "${long}". Signal: s.\nCriteria: C1 [signal; user "${long.slice(21)}"] x`;
    expect(problemsOf(auditQuotes(parseSpecs(text), [long]))).toEqual([]);
  });

  it('errors on a user criterion without a quote, warns on hedge words, and counts a quote once across versions', () => {
    const noQuote = auditQuotes(parseSpecs('Spec G3 v1 (proposed)\nDirective: "Build X". Signal: s.\nCriteria: C1 [grader; user] must not lose data'), [ASK]);
    expect(problemsOf(noQuote).map(p => p.text)).toContain('G3 C1 is by user but has no quote');
    const hedged = auditQuotes(parseSpecs('Spec G4 v1 (proposed)\nDirective: "Build X". Signal: s.\nCriteria: C1 [grader; user "maybe other teams will want this"] x'), ['Build X', 'maybe other teams will want this someday']);
    expect(problemsOf(hedged)).toEqual([{ level: 'warn', text: 'G4 C1: a user quote with a hedge word (maybe) should be a draft' }]);
    const twice = auditQuotes([...parseSpecs(spec('G1', 1)), ...parseSpecs(spec('G1', 2))], [ASK]);
    expect(twice).toHaveLength(2);
    expect(twice[1]!.versions).toEqual([1, 2]);
  });
});

const task = (id: number, to: string, pr?: string): TaskLite => ({ id: `T-${id}`, number: id, to, from: 'orchestrator', text: pr ?? '', prs: pr ? [pr] : [] });

describe('reviewRounds', () => {
  it('counts review tasks per PR as the most any reviewer got, against the PR #30 baseline', () => {
    const pr = 'https://github.com/o/r/pull/30';
    const tasks = [task(1, 'reviewer-claude', pr), task(2, 'reviewer-sol', pr), task(3, 'reviewer-claude', pr), task(4, 'reviewer-claude', pr), task(5, 'reviewer-claude', pr), task(6, 'reviewer-claude', pr), task(7, 'coder-1', pr), task(8, 'reviewer-sol')];
    const [first, second] = reviewRounds(tasks);
    expect(first).toMatchObject({ pr, rounds: 5, overBaseline: true, overCap: false });
    expect(second).toMatchObject({ pr: '(no PR named)', rounds: 1 });
  });
});

const TABLE = (rows: string[]) => `Goal G1 review\n\n| id | by | check | verdict | evidence | red to green |\n| --- | --- | --- | --- | --- | --- |\n${rows.join('\n')}\n`;

describe('criteria tables and streaks', () => {
  it('reads verdicts and the red to green cell', () => {
    const rows = parseCriteriaTables(TABLE(['| C1 | user | signal | unmet | test fails | base: fail, change: fail |', '| C2 | draft | grader | Not checkable | - | |', '| C3 | approved | signal | met | ok | base fail, change pass |']));
    expect(rows.map(r => [r.goal, r.id, r.by, r.check, r.verdict])).toEqual([['G1', 'C1', 'user', 'signal', 'unmet'], ['G1', 'C2', 'draft', 'grader', 'not checkable'], ['G1', 'C3', 'approved', 'signal', 'met']]);
    expect(rows[2]!.redGreen).toBe('base fail, change pass');
  });

  const review = (taskNumber: number, reviewer: string, artifact: string, verdict: string, by = 'user', check = 'signal'): Review =>
    ({ taskNumber, reviewer, artifact, rows: parseCriteriaTables(TABLE([`| C1 | ${by} | ${check} | ${verdict} | e | |`])) });

  it('grows on unmet signal or user criteria, resets on met, and is keyed by artifact', () => {
    const streaks = criterionStreaks([
      review(1, 'reviewer-claude', 'pr/1', 'unmet'), review(2, 'reviewer-claude', 'pr/1', 'unmet'), review(3, 'reviewer-claude', 'pr/1', 'not checkable'), review(4, 'reviewer-claude', 'pr/1', 'unmet'),
      review(5, 'reviewer-claude', 'pr/2', 'unmet'), review(6, 'reviewer-claude', 'pr/2', 'met'), review(7, 'reviewer-claude', 'pr/2', 'unmet'),
    ]);
    expect(streaks.find(s => s.artifact === 'pr/1')).toMatchObject({ max: 3, streak: 3, capReached: true });
    expect(streaks.find(s => s.artifact === 'pr/2')).toMatchObject({ max: 1, streak: 1, capReached: false });
  });

  it('does not count a grader-only criterion, and takes the worse verdict when the reviewers differ on a signal one', () => {
    const grader = criterionStreaks([1, 2, 3].map(n => review(n, 'reviewer-claude', 'pr/3', 'unmet', 'draft', 'grader')));
    expect(grader[0]).toMatchObject({ max: 0, capReached: false });
    const split = criterionStreaks([review(1, 'reviewer-claude', 'pr/4', 'met'), review(2, 'reviewer-sol', 'pr/4', 'unmet')]);
    expect(split[0]!.rounds).toEqual(['unknown']);
    expect(split[0]!.max).toBe(1);
    const graderSplit = criterionStreaks([review(1, 'reviewer-claude', 'pr/5', 'met', 'draft', 'grader'), review(2, 'reviewer-sol', 'pr/5', 'unmet', 'draft', 'grader')]);
    expect(graderSplit[0]!.rounds).toEqual(['n/a']);
  });

  it('counts only criteria that can block: user, or approved signal (a draft signal and an approved grader never count)', () => {
    const rounds = (by: string, check: string) => criterionStreaks([1, 2, 3, 4].map(n => review(n, 'reviewer-claude', 'pr/7', 'unmet', by, check)))[0]!;
    expect(rounds('draft', 'signal')).toMatchObject({ max: 0, capReached: false, counted: false });
    expect(rounds('approved', 'grader')).toMatchObject({ max: 0, capReached: false, counted: false });
    expect(rounds('approved', 'human')).toMatchObject({ max: 0, counted: false });
    expect(rounds('approved', 'signal')).toMatchObject({ max: 4, capReached: true, counted: true });
    expect(rounds('user', 'grader')).toMatchObject({ max: 4, capReached: true });
  });

  it('flags a round that followed three unmet in a row, and not an uncounted draft', () => {
    const streaks = criterionStreaks([1, 2, 3, 4].map(n => review(n, 'reviewer-claude', 'pr/8', 'unmet')));
    expect(capViolations(streaks)).toEqual(['G1 C1 on pr/8: round 4 followed 3 unmet']);
    expect(capViolations(criterionStreaks([1, 2, 3].map(n => review(n, 'reviewer-claude', 'pr/8', 'unmet'))))).toEqual([]);
    expect(capViolations(criterionStreaks([1, 2, 3, 4].map(n => review(n, 'reviewer-claude', 'pr/8', 'unmet', 'draft', 'signal'))))).toEqual([]);
    expect(capViolations(criterionStreaks(['unmet', 'unmet', 'met', 'unmet', 'unmet'].map((v, n) => review(n + 1, 'reviewer-claude', 'pr/8', v))))).toEqual([]);
  });

  it('counts graded rounds per artifact', () => {
    const reviews = [1, 2, 3, 4, 5, 6].map(n => review(n, 'reviewer-claude', 'pr/9', 'met'));
    expect(gradedRounds(reviews)).toEqual([{ artifact: 'pr/9', rounds: 6, overCap: true }]);
  });
});

const user = (text: string): TimelineLike => ({ type: 'user_message', text });
const write = (context: string): TimelineLike => ({ type: 'tool_call', name: 'paseo_project_update', detail: { input: { context } } });

describe('the orchestrator timeline', () => {
  it('keeps the user\'s words and drops what the plugin queued', () => {
    const items = [user('[task T-1 from x] hi'), user(ASK), user('[permission] y'), user('ok')];
    expect(userMessages(items)).toEqual([ASK, 'ok']);
  });

  it('infers ok, edit and ignore per spec, and the climb misses between versions', () => {
    const items = [
      user(ASK), write(spec('G1', 1)), user('ok'),
      write(`${spec('G1', 1)}\n\n${spec('G2', 1)}`), user('actually the signal should be a number I can see'),
      write(`${spec('G1', 1)}\n\n${spec('G2', 2, '', 'Z reaches X once', 'a number on a dashboard')}`),
      write(`${spec('G1', 1)}\n\n${spec('G2', 2, '', 'Z reaches X once', 'a number on a dashboard')}\n\n${spec('G3', 1)}`),
    ];
    const result = specAcceptance(eventsOf(items));
    expect(result.map(r => [r.goal, r.reaction, r.climbMisses])).toEqual([['G1', 'ok', []], ['G2', 'edit', ['signal']], ['G3', 'ignore', []]]);
  });

  it('marks a reply that is not a yes and not followed by an amend as an uncertain answer, and lets a label win', () => {
    const items = [write(spec('G1', 1)), user('what does the dead letter do?')];
    expect(specAcceptance(eventsOf(items))[0]).toMatchObject({ reaction: 'answer', uncertain: true });
    const labelled = specAcceptance(eventsOf(items), reactionLabels('- Spec G1 reaction: ignore'));
    expect(labelled[0]).toMatchObject({ reaction: 'ignore', labelled: true, uncertain: false });
  });

  it('reads a plain yes only when it is short', () => {
    expect(isPlainYes('ok')).toBe(true);
    expect(isPlainYes('yes, go ahead')).toBe(true);
    expect(isPlainYes('yes, and also add a retry limit of five with backoff')).toBe(false);
    expect(isPlainYes('no, stop')).toBe(false);
  });

  it('compares outcome and signal between versions', () => {
    const [a] = parseSpecs(spec('G1', 1));
    const [b] = parseSpecs(spec('G1', 2, '', 'Z reaches X once', 'something else'));
    expect(climbMissesBetween(a!, b!)).toEqual(['signal']);
    expect(loggedClimbMisses('2026-12-17: G5 amended (climb miss: signal)\nclimb miss: outcome')).toEqual([{ goal: 'G5', field: 'signal' }, { field: 'outcome' }]);
  });
});

describe('taskOf', () => {
  it('reads from, to, state and the first PR a task names', () => {
    const ext = 'https://github.com/BenjixD/agent-teams/a2a/extensions/team/v1';
    const parsed = taskOf({ id: 'T-12', status: { state: 'TASK_STATE_COMPLETED', message: { parts: [{ text: 'done https://github.com/o/r/pull/9' }] }, }, history: [{ parts: [{ text: 'review https://github.com/o/r/pull/7' }] }], metadata: { [ext]: { from: 'orchestrator', to: 'reviewer-sol' } } });
    expect(parsed).toMatchObject({ id: 'T-12', number: 12, from: 'orchestrator', to: 'reviewer-sol', state: 'completed', prs: ['https://github.com/o/r/pull/7', 'https://github.com/o/r/pull/9'] });
  });
});

describe('the stop-rule tally', () => {
  const specText = (n: number, by: string, check: string) => `Spec G${n} v1 (proposed)\nDirective: "d${n}". Signal: s.\nCriteria: C1 [${check}; ${by}] c`;
  const many = (count: number, by = 'user', check = 'signal') => parseSpecs(Array.from({ length: count }, (_, i) => specText(i + 1, by === 'user' ? 'user "q"' : by, check)).join('\n\n'));
  const reaction = (goal: string, r: 'ok' | 'ignore') => ({ goal, versions: [1], reaction: r, labelled: true, climbMisses: [], uncertain: false });
  const base = { acceptance: [], history: '', findingTexts: [], prRounds: [] };

  it('waits for ten specs, but says what would trip', () => {
    const result = tally({ ...base, specs: many(4, 'draft', 'grader') });
    expect(result.verdict).toBe('not enough specs yet');
    expect(result.provisional).toContain('blocking criterion beyond the directive');
  });

  it('falls back when too few specs got a reaction', () => {
    const specs = many(10);
    const acceptance = specs.map((s, i) => reaction(s.goal, i < 2 ? 'ok' : 'ignore'));
    const result = tally({ ...base, specs, acceptance });
    expect(result.rules.find(r => r.id === 'a')).toMatchObject({ tripped: true, value: 0.2 });
    expect(result.verdict).toBe('fall back to B0 + coverage line');
  });

  it('continues when the specs are read, can block and have a signal', () => {
    const specs = many(10);
    const acceptance = specs.map((s, i) => reaction(s.goal, i < 5 ? 'ok' : 'ignore'));
    const result = tally({ ...base, specs, acceptance, prRounds: [{ pr: 'p', reviewers: {}, rounds: 3, overBaseline: false, overCap: false }] });
    expect(result.verdict).toBe('continue');
    expect(result.rules.every(r => r.tripped !== true)).toBe(true);
  });

  it('trips on unverifiable goals (no signal criterion, or the history says so) and on harm', () => {
    const specs = many(10, 'user', 'grader');
    const history = 'G1 ended unverifiable: no executable signal';
    expect(unverifiableGoals(history)).toEqual(['G1']);
    const acceptance = specs.map(s => reaction(s.goal, 'ok'));
    const result = tally({ ...base, specs, acceptance, history, findingTexts: ['- checklist:idempotency rejected-irrelevant\n- criterion:C2 rejected-irrelevant\n- checklist:retry accepted\n- criterion:C1 rejected-irrelevant\n- checklist:x rejected-irrelevant'] });
    expect(result.rules.find(r => r.id === 'c')!.tripped).toBe(true);
    expect(result.rules.find(r => r.id === 'harm-findings')).toMatchObject({ tripped: true, value: 0.8 });
    const slow = tally({ ...base, specs, acceptance, prRounds: [{ pr: 'a', reviewers: {}, rounds: 6, overBaseline: true, overCap: true }, { pr: 'b', reviewers: {}, rounds: 5, overBaseline: true, overCap: false }] });
    expect(slow.rules.find(r => r.id === 'harm-rounds')!.tripped).toBe(true);
    expect(THRESHOLDS.baselineRounds).toBe(4);
  });

  it('counts spec\'d directives, not goals: ten attached to one goal are ten specs, and a rewritten context is not counted again', () => {
    const attached = (n: number) => `Spec G1 v1 (proposed)\nDirective: "directive ${n}". Signal: s.\nCriteria: C1 [signal; user "q"] c`;
    const tenToOne = parseSpecs(Array.from({ length: 10 }, (_, i) => attached(i + 1)).join('\n\n'));
    expect(specdDirectives(tenToOne)).toBe(10);
    const result = tally({ ...base, specs: tenToOne, acceptance: [reaction('G1', 'ok')] });
    expect(result).toMatchObject({ specs: 10, goalCount: 1, enough: true });
    const rewritten = [...parseSpecs(attached(1)), ...parseSpecs(attached(1)), ...parseSpecs(attached(1).replace('v1', 'v2'))];
    expect(specdDirectives(rewritten)).toBe(1);
    expect(tally({ ...base, specs: rewritten }).enough).toBe(false);
  });

  it('uses the directive as the unit of readiness and of rules (a) and (b): ten directives on one goal, one answered, trip the reaction rule', () => {
    const attached = (n: number, criterion: string) => `Spec G1 v1 (proposed)\nDirective: "directive ${n}". Signal: s.\nCriteria: C1 [${criterion}] c`;
    const run = (criterion: string) => {
      const texts = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map(n => attached(n, criterion));
      const items = texts.flatMap((text, i) => [write(text), ...(i === 0 ? [user('ok')] : [])]);
      const specs = texts.flatMap(text => parseSpecs(text));
      return tally({ ...base, specs, acceptance: specAcceptance(eventsOf(items)) });
    };
    const drafted = run('grader; draft');
    expect(drafted).toMatchObject({ specs: 10, goalCount: 1, reactions: { ok: 1, ignore: 9, unknown: 0 }, enough: true, verdict: 'fall back to B0 + coverage line' });
    expect(drafted.rules.find(r => r.id === 'a')).toMatchObject({ tripped: true, value: 0.1, detail: expect.stringContaining('1 of 10 specs') });
    expect(drafted.rules.find(r => r.id === 'b')).toMatchObject({ tripped: true, value: 0, detail: expect.stringContaining('0 of 10 specs') });
    const blocking = run('signal; user "q"');
    expect(blocking.rules.find(r => r.id === 'b')).toMatchObject({ tripped: false, value: 1, detail: expect.stringContaining('10 of 10 specs') });
  });

  it('trips the findings harm rule on four of four rejected, with no minimum count', () => {
    const specs = many(10);
    const acceptance = specs.map(s => reaction(s.goal, 'ok'));
    const four = tally({ ...base, specs, acceptance, findingTexts: Array.from({ length: 4 }, (_, i) => `- criterion:C${i + 1} rejected-irrelevant`) });
    expect(four.rules.find(r => r.id === 'harm-findings')).toMatchObject({ tripped: true, value: 1 });
    expect(four.verdict).toBe('fall back to B0 + coverage line');
    const half = tally({ ...base, specs, acceptance, findingTexts: ['criterion:C1 rejected-irrelevant', 'criterion:C2 accepted'] });
    expect(half.rules.find(r => r.id === 'harm-findings')!.tripped).toBe(false);
    expect(tally({ ...base, specs, acceptance }).rules.find(r => r.id === 'harm-findings')!.tripped).toBeUndefined();
  });

  it('counts the latest version of a goal once, tolerates no specs, and counts tagged findings', () => {
    const v = parseSpecs(`${specText(1, 'draft', 'grader')}\n\n${specText(1, 'user "q"', 'signal').replace('v1', 'v2')}`);
    expect(latestSpecs(v).map(s => [s.goal, s.version])).toEqual([['G1', 2]]);
    expect(tally({ ...base, specs: [] }).verdict).toBe('not enough specs yet');
    expect(taggedFindings(['checklist:idempotency accepted', 'no tag accepted', 'criterion:C1 rejected-irrelevant'])).toEqual({ accepted: 1, rejected: 1 });
  });
});
