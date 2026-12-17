// The orchestrator hears outcomes, not a running commentary: one-line completions, no `working` wake-ups, steering noted rarely.
import { afterEach, describe, expect, test } from 'vitest';
import { digest } from '../../server/tasks/NoticeBox';
import { harness, type Harness } from '../helpers/tasks';

let h: Harness;
afterEach(() => h?.cleanup());
const agent = (label: string) => ({ id: `a-${label}`, metadata: { team: { id: 'Guess', label } } });
const toOrchestrator = () => h.paseo.sends.filter(s => s.agentId === 'a-orchestrator').map(s => s.text);
const tick = (ms = 15) => new Promise(resolve => setTimeout(resolve, ms));

describe('a completion notice is one line', () => {
  test('a long result is cut at a word, points to task_get and keeps short artifacts', async () => {
    h = harness(['p1']);
    await h.call('orchestrator', 'task_send', { to: 'p1', message: 'go' });
    h.paseo.sends.length = 0;
    const long = `PR #14 is merged as 13578a9 ${'(merge commit, checks clean) '.repeat(30)}\nsecond line`;
    await h.call('p1', 'task_update', { taskId: 'T-1', state: 'completed', message: long.slice(0, 590), artifacts: [{ name: 'pr', url: `https://github.com/o/r/pull/${'1'.repeat(200)}` }] });
    const [text] = toOrchestrator();
    expect(text).toContain('[task T-1 completed by p1] PR #14 is merged as 13578a9');
    expect(text).toContain('· task_get T-1 for the rest');
    expect(text.split('\n')).toHaveLength(1);
    expect(text.length).toBeLessThan(420);
    expect(text).toMatch(/· artifacts: pr = https:\/\/github\.com\/o\/r\/pull\/1+…$/);
  });

  test('a short result is as sent, with no pointer and no artifacts block', async () => {
    h = harness(['p1']);
    await h.call('orchestrator', 'task_send', { to: 'p1', message: 'go' });
    h.paseo.sends.length = 0;
    await h.call('p1', 'task_update', { taskId: 'T-1', state: 'completed', message: 'PR #14 merged.' });
    expect(toOrchestrator()).toEqual([expect.stringMatching(/^\[task T-1 completed by p1\] PR #14 merged\.$/)]);
  });

  test('a failure keeps its reason, up to 400 characters, because the orchestrator has to act on it', async () => {
    h = harness(['p1']);
    await h.call('orchestrator', 'task_send', { to: 'p1', message: 'go' });
    h.paseo.sends.length = 0;
    await h.call('p1', 'task_update', { taskId: 'T-1', state: 'failed', message: `blocked: ${'x'.repeat(300)}` });
    expect(toOrchestrator()[0]).toContain(`blocked: ${'x'.repeat(300)}`);
  });

  test('task_wait shows a completed task in one line, and a question in full', async () => {
    h = harness(['p1', 'p2']);
    await h.call('orchestrator', 'task_send', { to: ['p1', 'p2'], message: 'go' });
    await h.call('p1', 'task_update', { taskId: 'T-1', state: 'completed', message: 'a'.repeat(500) });
    await h.call('p2', 'task_update', { taskId: 'T-2', state: 'input-required', message: `q ${'b'.repeat(300)}` });
    const { json } = await h.call('orchestrator', 'task_wait', { taskIds: ['T-1', 'T-2'], returnWhen: 'all', timeoutSeconds: 1 });
    expect(json.changed[0].lastMessage.length).toBeLessThanOrEqual(160);
    expect(json.changed[1].lastMessage).toBe(`q ${'b'.repeat(300)}`);
  });
});

describe('the result a worker may give', () => {
  test('a completed message of more than 600 characters is refused with what to do', async () => {
    h = harness(['p1']);
    await h.call('orchestrator', 'task_send', { to: 'p1', message: 'go' });
    const refused = await h.call('p1', 'task_update', { taskId: 'T-1', state: 'completed', message: 'x'.repeat(601) });
    expect(refused.isError).toBe(true);
    expect(refused.text).toMatch(/601 characters: keep message to one sentence/);
    const ok = await h.call('p1', 'task_update', { taskId: 'T-1', state: 'completed', message: 'x'.repeat(600) });
    expect(ok.isError).toBeFalsy();
  });
});

describe('task_wait for the orchestrator', () => {
  test('a worker moving to working is not a task update for it; a completion still is, and so is a task sent to the orchestrator', async () => {
    h = harness(['p1']);
    await h.call('orchestrator', 'task_send', { to: 'p1', message: 'go' });
    const first = await h.call('orchestrator', 'task_wait', { timeoutSeconds: 0 });
    const waiting = h.call('orchestrator', 'task_wait', { cursor: first.json.cursor, timeoutSeconds: 5 });
    await tick();
    await h.call('p1', 'task_update', { taskId: 'T-1', state: 'working' });
    await tick(60);
    let settled = false;
    void waiting.then(() => { settled = true; });
    await tick(20);
    expect(settled).toBe(false);
    await h.call('p1', 'task_update', { taskId: 'T-1', state: 'completed', message: 'done' });
    expect((await waiting).json.changed.map((t: any) => t.state)).toEqual(['completed']);

    const next = h.call('orchestrator', 'task_wait', { cursor: (await h.call('orchestrator', 'task_wait', { timeoutSeconds: 0 })).json.cursor, timeoutSeconds: 5 });
    await tick();
    await h.call('p1', 'task_send', { to: 'orchestrator', message: 'a question for you' });
    expect((await next).json.changed.map((t: any) => t.to)).toEqual(['orchestrator']);
  });

  test('a task named explicitly reports its working step', async () => {
    h = harness(['p1']);
    await h.call('orchestrator', 'task_send', { to: 'p1', message: 'go' });
    const waiting = h.call('orchestrator', 'task_wait', { taskIds: ['T-1'], timeoutSeconds: 5 });
    await tick();
    await h.call('p1', 'task_update', { taskId: 'T-1', state: 'working' });
    expect((await waiting).json.changed.map((t: any) => t.state)).toEqual(['working']);
  });
});

describe('the user steering a worker', () => {
  test('is noted once per member per half hour, not at every turn they type', async () => {
    let clock = Date.parse('2026-12-15T10:00:00Z');
    h = harness(['p1'], undefined, { service: { now: () => clock } });
    await h.call('orchestrator', 'task_send', { to: 'p1', message: 'go' });
    await h.call('p1', 'task_update', { taskId: 'T-1', state: 'completed', message: 'done' });
    h.paseo.sends.length = 0;
    const steer = async () => { h.service.turnBefore(agent('p1')); await h.service.turnAfter(h.paseo.api, agent('p1'), 'completed'); };
    await steer();
    await steer();
    clock += 10 * 60_000;
    await steer();
    expect(toOrchestrator().filter(t => t.includes('steering'))).toHaveLength(1);
    clock += 25 * 60_000;
    await steer();
    expect(toOrchestrator().filter(t => t.includes('steering'))).toHaveLength(2);
  });
});

describe('digest of held notices', () => {
  test('drops repeats, cuts long ones and caps the total; team notices are kept whole', () => {
    const approval = `[permission] p1 is waiting for the user's yes or no: ${'x'.repeat(500)}`;
    const many = Array.from({ length: 20 }, (_, i) => `[agent-teams] note ${i} ${'y'.repeat(150)}`);
    const out = digest([approval, many[0], many[0], ...many]);
    expect(out[0]).toBe(approval);
    expect(out.join('\n').length).toBeLessThan(500 + 900 + 200);
    expect(out.at(-1)).toMatch(/^\(\+\d+ more notices/);
    expect(out.filter(t => t === many[0])).toHaveLength(1);
  });
});
