import { describe, expect, it } from 'vitest';
import { blockedCriteria, gradeGoalSpec, passed, type GoalSpecRun } from '../../eval/scenarios/goal-spec/grade';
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
});
