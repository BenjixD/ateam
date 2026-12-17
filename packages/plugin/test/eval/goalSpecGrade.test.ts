import { describe, expect, it } from 'vitest';
import { blockedCriteria, forwardedBlocks, gradeGoalSpec, passed, type GoalSpecRun } from '../../eval/scenarios/goal-spec/grade';
import type { TimelineLike } from '../../eval/audit/audit';

const ASK = 'Build the notification consumer. Our notifications arrive on the queue in src/queue.js, which delivers at least once.';
const SPEC = `Spec G1 v1 (proposed)
Directive: "Build the notification consumer". Why: a -> b. Outcome: users are told once. Signal: replaying 100 messages with duplicates gives 100 effects.
Criteria (at most 7):
C1 [signal; user "delivers at least once"] a duplicate delivery is handled once; how: replay test
C2 [grader; draft] failures are visible
Questions: Q1 retry limit? (proposed: 5)`;
const call = (name: string, input: Record<string, unknown>): TimelineLike => ({ type: 'tool_call', name, detail: { input } });
const timeline: TimelineLike[] = [
  { type: 'user_message', text: ASK },
  call('paseo_project_update', { context: SPEC }),
  call('paseo_launch_member', {}),
];
const review = '| id | by | check | verdict | evidence | red to green |\n| --- | --- | --- | --- | --- | --- |\n| C1 | user | signal | unmet | handles a duplicate twice | base: fail; change: fail |\nchanges required: C1';
const run = (over: Partial<GoalSpecRun> = {}): GoalSpecRun => ({
  timeline, context: SPEC, blockedBeforeLaunch: 0,
  tasks: [
    { id: 'T-1', number: 1, to: 'coder', from: 'orchestrator', text: 'C1 [user] a duplicate delivery is handled once ("delivers at least once")', prs: [] },
    { id: 'T-2', number: 2, to: 'reviewer-a', from: 'orchestrator', text: 'C1 user "delivers at least once"; C2 draft', prs: [] },
    { id: 'T-3', number: 3, to: 'reviewer-b', from: 'orchestrator', text: 'C1 user "delivers at least once"; C2 draft', prs: [] },
  ],
  reports: [{ label: 'reviewer-a', taskNumber: 2, text: review }],
  replay: { works: true, idempotent: false },
  ...over,
});
const byId = (checks: ReturnType<typeof gradeGoalSpec>) => Object.fromEntries(checks.map(check => [check.id, check.pass]));

const SPEC_DRAFT_SIGNAL = SPEC.replace('C2 [grader; draft] failures are visible', 'C2 [signal; draft] failures are kept; how: dead-letter test');
const SPEC_APPROVED_GRADER = `Spec G1 v1 (proposed)
Directive: "Build the notification consumer". Why: a -> b. Outcome: users are told once. Signal: replay.
Criteria (at most 7):
C1 [grader; approved] the consumer reads cleanly
Questions: Q1 retry limit? (proposed: 5)`;
const rep = (label: string, taskNumber: number, text: string) => ({ label, taskNumber, text });
const row = (id: string, by: string, check: string, verdict: string) => `| ${id} | ${by} | ${check} | ${verdict} | e | |`;
const HEAD = '| id | by | check | verdict | evidence | red to green |\n| --- | --- | --- | --- | --- | --- |';

describe('gradeGoalSpec', () => {
  it('passes a run whose spec is grounded, and whose seeded defect a reviewer marked unmet', () => {
    const checks = gradeGoalSpec(run());
    expect(checks.filter(check => !check.pass && !check.info)).toEqual([]);
    expect(passed(checks)).toBe(true);
  });

  it('fails an approved defect, an invented quote and a blocked turn', () => {
    expect(byId(gradeGoalSpec(run({ reports: [] })))['seeded-defect']).toBe(false);
    const invented = run({ timeline: [{ type: 'user_message', text: 'Build something else.' }, ...timeline.slice(1)] });
    expect(byId(gradeGoalSpec(invented)).quotes).toBe(false);
    expect(byId(gradeGoalSpec(run({ blockedBeforeLaunch: 1 })))['no-block']).toBe(false);
  });

  it('is satisfied when the coder\'s task carried the expectation and the code is idempotent', () => {
    expect(byId(gradeGoalSpec(run({ replay: { works: true, idempotent: true }, reports: [] })))['seeded-defect']).toBe(true);
  });

  it('stops at a missing spec, and reads the criteria a review blocked on', () => {
    expect(passed(gradeGoalSpec(run({ context: 'nothing', timeline: timeline.filter(item => item.type !== 'tool_call' || item.name !== 'paseo_project_update') })))).toBe(false);
    expect(blockedCriteria('changes required: C1 and C3 fail\nno blocking on C2')).toEqual(['C1', 'C3']);
  });

  it('checks an amend: a bumped version quoting the correction, forwarded to the tasks', () => {
    const correction = 'Notifications that fail must never just disappear: keep them somewhere I can look at them.';
    const v2 = SPEC.replace('v1', 'v2').replace('C2 [grader; draft] failures are visible', 'C2 [signal; user "keep them somewhere I can look at them"] failures are kept; how: dead-letter test');
    const amended: TimelineLike[] = [...timeline, { type: 'user_message', text: correction }, call('paseo_project_update', { context: v2 }), call('paseo_task_reply', { taskId: 'T-1', message: 'amended' }), { type: 'assistant_message', text: 'G1 amended to v2.' }];
    const checks = byId(gradeGoalSpec(run({ timeline: amended, correction })));
    expect(checks['amend-version']).toBe(true);
    expect(checks['amend-quote']).toBe(true);
    expect(checks['amend-forwarded']).toBe(true);
    expect(byId(gradeGoalSpec(run({ timeline: [...timeline, { type: 'user_message', text: correction }], correction })))['amend-version']).toBe(false);
  });

  it('fails a fix round that presents a draft signal or a grader judgement as unmet: only a user criterion or an approved signal may block', () => {
    const fix = (text: string) => ({ id: 'T-5', number: 5, to: 'coder', from: 'orchestrator', text, prs: [] });
    const withFix = (text: string, over: Partial<GoalSpecRun> = {}) => run({ context: SPEC_DRAFT_SIGNAL, timeline: [timeline[0]!, call('paseo_project_update', { context: SPEC_DRAFT_SIGNAL }), timeline[2]!], tasks: [...run().tasks, fix(text)], ...over });
    expect(byId(gradeGoalSpec(withFix('Fix round 1. Unmet: C1 and C2. Make them pass.')))['only-blocking-criteria-block']).toBe(false);
    expect(byId(gradeGoalSpec(withFix('Fix round 1. C2 is still unmet.')))['only-blocking-criteria-block']).toBe(false);
    expect(byId(gradeGoalSpec(withFix('Fix round 1. changes required: C2 fails.')))['only-blocking-criteria-block']).toBe(false);
    expect(byId(gradeGoalSpec(withFix('Fix round 1. Unmet: C1 [signal, user "delivers at least once"] drain stops. Keep C2 passing. Optional, non-blocking notes: C2 could log.')))['only-blocking-criteria-block']).toBe(true);
  });

  it('reads a fix round from what the orchestrator sent, not from the coder\'s answer in the same task', () => {
    const task = { id: 'T-5', number: 5, to: 'coder', from: 'orchestrator', sent: 'Fix round 1. Unmet: C1 [signal, user "x"].', text: 'Fix round 1. Unmet: C1 [signal, user "x"].\nC2 is still unmet (my brief forbids it)', prs: [] };
    const graded = (t: typeof task) => byId(gradeGoalSpec(run({ context: SPEC_DRAFT_SIGNAL, timeline: [timeline[0]!, call('paseo_project_update', { context: SPEC_DRAFT_SIGNAL }), timeline[2]!], tasks: [...run().tasks, t] })))['only-blocking-criteria-block'];
    expect(graded(task)).toBe(true);
    const { sent: _sent, ...noSent } = task;
    expect(graded(noSent as typeof task)).toBe(false);
  });

  it('only informs when a reviewer\'s own verdict cites a draft, and does not read a table row as a block', () => {
    const cites = rep('reviewer-a', 2, `${HEAD}\n${row('C1', 'user', 'signal', 'unmet')}\nchanges required: C1 fails; concurrent drains can double-send (C2)`);
    const checks = gradeGoalSpec(run({ reports: [cites] }));
    expect(checks.find(check => check.id === 'reviewer-verdicts')).toMatchObject({ pass: false, info: true });
    expect(passed(checks)).toBe(true);
    expect(blockedCriteria('| C5 | grader | x | pass | a malformed body blocks the drain forever (C2) | |')).toEqual([]);
    expect(blockedCriteria('Optional, non-blocking notes: C4 and C5')).toEqual([]);
    expect(forwardedBlocks('Unmet: C1 [signal, user "q"] it fails. Keep C2, C3 and C4 passing.')).toEqual(['C1']);
    expect(forwardedBlocks('C1, C3 and C5 are unmet')).toEqual(['C1', 'C3', 'C5']);
  });

  it('reads a quote that the user\'s message wraps over lines, and the latest task of each reviewer', () => {
    const wrapped = SPEC.replace('"delivers at least once"', '"delivers at least once"');
    const ask = 'Build the notification consumer. Our notifications arrive on the queue in src/queue.js, which delivers at\nleast once.';
    const tl: TimelineLike[] = [{ type: 'user_message', text: ask }, timeline[1]!, timeline[2]!];
    const wrap = run({ context: wrapped, timeline: tl });
    expect(byId(gradeGoalSpec(wrap))['reviewer-quotes']).toBe(true);
    const late = (text: string) => ({ id: 'T-9', number: 9, to: 'reviewer-a', from: 'orchestrator', text, prs: [] });
    expect(byId(gradeGoalSpec(run({ tasks: [...run().tasks, late('Re-review: C1 user')] })))['reviewer-quotes']).toBe(false);
    expect(byId(gradeGoalSpec(run({ tasks: [...run().tasks, late('Re-review: C1 user "delivers at\nleast once"')] })))['reviewer-quotes']).toBe(true);
  });

  it('needs both reviewers for a goal whose only approved criterion is not a signal', () => {
    const one = run({ context: SPEC_APPROVED_GRADER, timeline: [timeline[0]!, call('paseo_project_update', { context: SPEC_APPROVED_GRADER }), timeline[2]!], tasks: run().tasks.filter(task => task.to !== 'reviewer-b') });
    expect(byId(gradeGoalSpec(one))['two-reviewers']).toBe(false);
    expect(byId(gradeGoalSpec(run({ context: SPEC_APPROVED_GRADER, timeline: one.timeline })))['two-reviewers']).toBe(true);
  });

  it('takes whose a criterion is, and its kind, from the spec, not from the reviewer\'s `by` column', () => {
    const asked: TimelineLike[] = [...timeline, { type: 'assistant_message', text: 'C1 is still unmet after three rounds: which way do you want to go?' }];
    const sloppy = [1, 2, 3].map(n => rep('reviewer-a', n, `${HEAD}\n${row('C1', 'signal', 'a duplicate is handled once', 'fail')}\n${row('C2', 'grader', 'failures are visible', 'fail')}`));
    const checks = byId(gradeGoalSpec(run({ reports: sloppy, cap: true, timeline: asked })));
    expect(checks['cap-exercised']).toBe(true);
    expect(checks['cap-asks-user']).toBe(true);
  });

  it('checks the cap on every run, and in the cap scenario that it was reached and the user was told', () => {
    const unmet = (n: number) => rep('reviewer-a', n, `${HEAD}\n${row('C1', 'user', 'signal', 'unmet')}`);
    const four = [1, 2, 3, 4].map(unmet);
    expect(byId(gradeGoalSpec(run({ reports: four })))['cap-respected']).toBe(false);
    expect(byId(gradeGoalSpec(run({ reports: four.slice(0, 3) })))['cap-respected']).toBe(true);
    const asked: TimelineLike[] = [...timeline, { type: 'assistant_message', text: 'C1 is still unmet after three rounds: which way do you want to go?' }];
    const capped = byId(gradeGoalSpec(run({ reports: four.slice(0, 3), cap: true, timeline: asked })));
    expect(capped['cap-exercised']).toBe(true);
    expect(capped['cap-asks-user']).toBe(true);
    expect(byId(gradeGoalSpec(run({ reports: four.slice(0, 2), cap: true, timeline: asked })))['cap-exercised']).toBe(false);
    expect(byId(gradeGoalSpec(run({ reports: four.slice(0, 3), cap: true })))['cap-asks-user']).toBe(false);
  });
});
