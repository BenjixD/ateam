// Per-agent and per-task measurement: turns, time, tool calls and tokens, kept from the turn hooks.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { describeUsage, Metrics, opencodeTokens, type Tokens, type TokenSource } from '../../server/metrics';
import { toTaskState } from '../../server/protocol';
import { Identity } from '../../server/team/identity';
import { TeamNotes, TeamState } from '../../server/team/teamState';
import { hookAgent } from '../helpers/fakes';
import { harness, member, type Harness } from '../helpers/tasks';

let h: Harness;
let metrics: Metrics;
let clock: number;
let totals: Record<string, Tokens | undefined>;

const tokens = (input: number, output = 0, cost = 0): Tokens => ({ input, output, reasoning: 0, cacheRead: 0, cacheWrite: 0, cost });
const source: TokenSource = async (provider, sessionId) => (provider.startsWith('opencode') ? totals[sessionId] : undefined);
const agent = (label: string, provider = 'opencode-team/anthropic/x') => hookAgent({ id: `a-${label}`, provider, metadata: { team: { id: 'Guess', label } } });
const toolCall = (callId: string, turnId?: string) => ({ type: 'tool_call', callId, ...(turnId ? { turnId } : {}) }) as never;

/** One whole turn of `label`: start, `during` (what happens in it), `ms` later the end. */
async function turn(label: string, ms: number, during: () => void = () => {}, turnId = 't1', provider?: string) {
  await metrics.turnStarted(h.paseo.api, agent(label, provider));
  during();
  clock += ms;
  await metrics.turnEnded(h.paseo.api, agent(label, provider), turnId);
}
const send = (to = 'coder') => h.service.store.create('guess', { from: 'orchestrator', to, message: 'do it' }).id;
const finish = (id: string, by = 'coder', state = 'completed') => h.service.store.update('guess', id, { by, state: toTaskState(state as never), message: 'ok' });

beforeEach(() => {
  clock = Date.now();
  totals = { ses_a: tokens(1000, 100, 1), ses_b: tokens(500, 50, 0.5) };
  h = harness(['coder', 'reviewer'], [member('coder'), member('reviewer')]);
  h.paseo.addAgent('a-coder', { sessionId: 'ses_a' });
  h.paseo.addAgent('a-reviewer', { sessionId: 'ses_b' });
  metrics = new Metrics({ store: h.store, tasks: h.service, identity: new Identity({ store: h.store }), tokens: source, now: () => clock });
});
afterEach(() => h?.cleanup());

describe('a turn', () => {
  test('adds its time, tool calls and the growth of the session totals to the agent', async () => {
    await turn('coder', 5000, () => {
      h.paseo.agents.get('a-coder')!.timeline.push(toolCall('c1'), toolCall('c1'), toolCall('c2'), { type: 'assistant_message', text: 'hi' });
      totals.ses_a = tokens(1300, 150, 1.4);
    });
    expect(metrics.agent('guess', 'coder')).toMatchObject({ turns: 1, activeMs: 5000, toolCalls: 2, tokens: { input: 300, output: 50, cost: expect.closeTo(0.4) } });
    expect(metrics.agent('guess', 'coder')?.tokenGaps).toBeUndefined();
  });

  test('the second turn adds only what came after the first', async () => {
    await turn('coder', 1000, () => { totals.ses_a = tokens(1100, 100, 1); });
    await turn('coder', 2000, () => { totals.ses_a = tokens(1500, 200, 2); });
    expect(metrics.agent('guess', 'coder')).toMatchObject({ turns: 2, activeMs: 3000, tokens: { input: 500, output: 100 } });
  });

  test('turns by agents that are not on a team are not recorded', async () => {
    await metrics.turnStarted(h.paseo.api, hookAgent({ id: 'a-stranger', metadata: {} }));
    await metrics.turnEnded(h.paseo.api, hookAgent({ id: 'a-stranger', metadata: {} }), 't');
    expect(existsSync(join(h.store.folder('guess'), 'metrics.json'))).toBe(false);
  });

  test('the figures are kept in the team folder and read again after a restart', async () => {
    await turn('coder', 4000);
    const again = new Metrics({ store: h.store, tasks: h.service, identity: new Identity({ store: h.store }), tokens: source });
    expect(again.agent('guess', 'coder')).toMatchObject({ turns: 1, activeMs: 4000 });
    expect(JSON.parse(readFileSync(join(h.store.folder('guess'), 'metrics.json'), 'utf8')).agents.coder.turns).toBe(1);
  });
});

describe('the gaps', () => {
  test('an agent with no token source has time and tool calls and no tokens, and says so', async () => {
    h.paseo.addAgent('a-claude', { provider: 'claude' } as never);
    h.store.update('guess', team => { team.members.push({ label: 'claude', serverId: 'srv_1', agentId: 'a-claude', provider: 'claude', addedAt: 'now' }); });
    await turn('claude', 3000, () => h.paseo.agents.get('a-claude')!.timeline.push(toolCall('x')), 't1', 'claude');
    const usage = metrics.agent('guess', 'claude')!;
    expect(usage).toMatchObject({ turns: 1, activeMs: 3000, toolCalls: 1 });
    expect(usage.tokens).toBeUndefined();
    expect(describeUsage(usage)).toContain('tokens not available');
  });

  test('a turn whose tokens cannot be read is a gap, not zero, and the next one picks up from the last reading', async () => {
    await turn('coder', 1000);
    totals.ses_a = undefined;
    await turn('coder', 1000);
    totals.ses_a = tokens(1800, 100, 1);
    await turn('coder', 1000);
    expect(metrics.agent('guess', 'coder')).toMatchObject({ turns: 3, tokenGaps: 1, tokens: { input: 800 } });
    expect(describeUsage(metrics.agent('guess', 'coder')!)).toContain('+1 turn unread');
  });

  test('an agent seen for the first time at the end of its turn has no start to subtract from: a gap, and a baseline', async () => {
    await metrics.turnEnded(h.paseo.api, agent('coder'), 't1');
    totals.ses_a = tokens(1200, 100, 1);
    await turn('coder', 1000);
    expect(metrics.agent('guess', 'coder')).toMatchObject({ turns: 2, tokenGaps: 1, tokens: { input: 200 } });
  });

  test('a replaced agent with the same label keeps the totals and starts a new baseline', async () => {
    await turn('coder', 1000, () => { totals.ses_a = tokens(1100, 100, 1); });
    h.store.update('guess', team => { team.members.find(m => m.label === 'coder')!.agentId = 'a-coder2'; });
    h.paseo.addAgent('a-coder2', { sessionId: 'ses_c' });
    totals.ses_c = tokens(9000, 0, 0);
    const second = hookAgent({ id: 'a-coder2', provider: 'opencode-team/anthropic/x', metadata: { team: { id: 'Guess', label: 'coder' } } });
    await metrics.turnStarted(h.paseo.api, second);
    totals.ses_c = tokens(9400, 0, 0);
    clock += 500;
    await metrics.turnEnded(h.paseo.api, second, 't');
    expect(metrics.agent('guess', 'coder')).toMatchObject({ agentId: 'a-coder2', turns: 2, activeMs: 1500, tokens: { input: 500 } });
  });
});

describe('the tasks', () => {
  test('a turn counts for the task the agent held in it, also the one it finished', async () => {
    const id = send();
    await turn('coder', 6000, () => { h.paseo.agents.get('a-coder')!.timeline.push(toolCall('c1')); totals.ses_a = tokens(1200, 100, 1.2); finish(id); });
    const task = metrics.task('guess', id)!;
    expect(task).toMatchObject({ label: 'coder', turns: 1, activeMs: 6000, toolCalls: 1, tokens: { input: 200 } });
    expect(task.elapsedMs).toBeGreaterThanOrEqual(0);
    expect(metrics.agent('guess', 'coder')!.unattributed).toBeUndefined();
  });

  test('a turn with no task counts for the agent only, as unattributed', async () => {
    await turn('coder', 2000, () => { totals.ses_a = tokens(1100, 100, 1); });
    expect(metrics.agent('guess', 'coder')).toMatchObject({ turns: 1, unattributed: { turns: 1, activeMs: 2000, tokens: { input: 100 } } });
  });

  test('a task already finished before the turn gets nothing from it', async () => {
    const id = send();
    finish(id);
    clock += 60_000;
    await turn('coder', 1000);
    expect(metrics.task('guess', id)).toBeUndefined();
  });

  test('two tasks in one turn share it, and their figures add up to the agent\'s', async () => {
    const a = send();
    const b = send();
    await turn('coder', 5001, () => { h.paseo.agents.get('a-coder')!.timeline.push(toolCall('1'), toolCall('2'), toolCall('3')); totals.ses_a = tokens(1301, 100, 1); });
    const x = metrics.task('guess', a)!;
    const y = metrics.task('guess', b)!;
    expect(x.activeMs + y.activeMs).toBe(5001);
    expect(x.toolCalls + y.toolCalls).toBe(3);
    expect(x.tokens!.input + y.tokens!.input).toBe(301);
    expect(x.turns + y.turns).toBe(1);
  });

  test('a finished task gets a task.metrics event in events.jsonl, and an open one does not', async () => {
    const open = send('reviewer');
    const id = send();
    await turn('reviewer', 1000);
    await turn('coder', 3000, () => finish(id));
    const events = h.service.store.events('guess').entries().filter(e => e.name === 'task.metrics');
    expect(events).toHaveLength(1);
    expect(events[0].data).toMatchObject({ taskId: id, label: 'coder', activeMs: 3000, turns: 1 });
    expect(events.some(e => e.data.taskId === open)).toBe(false);
    const logged = readFileSync(join(h.store.folder('guess'), 'events.jsonl'), 'utf8');
    expect(logged).toContain('"name":"task.metrics"');
  });

  test('task_wait is not woken by the metrics event', async () => {
    const id = send();
    await turn('coder', 100, () => finish(id));
    const after = h.service.store.events('guess').after(0);
    expect(after.filter(e => e.name === 'task.updated').length).toBeGreaterThan(0);
    expect(after.some(e => e.name === 'task.metrics')).toBe(true);
  });
});

describe('the tool calls of a turn', () => {
  test('only the calls of this turn count when the timeline says which turn they are from', async () => {
    await turn('coder', 1000, () => h.paseo.agents.get('a-coder')!.timeline.push(toolCall('old', 't0'), toolCall('a', 't1'), toolCall('b', 't1')));
    expect(metrics.agent('guess', 'coder')!.toolCalls).toBe(2);
  });

  test('a timeline that cannot be read counts none and does not stop the rest', async () => {
    h.paseo.agents.get('a-coder')!.timeline = undefined as never;
    await turn('coder', 1000);
    expect(metrics.agent('guess', 'coder')).toMatchObject({ turns: 1, toolCalls: 0, activeMs: 1000 });
  });
});

describe('team_state', () => {
  test('shows what a member and its current task have used, and nothing when nothing was recorded', async () => {
    const state = new TeamState({ store: h.store, tasks: h.service, notes: new TeamNotes(id => h.store.folder(id)), metrics, now: () => clock });
    const before = state.render(await state.snapshot(h.paseo.api, h.team()));
    expect(before).not.toContain('used:');
    const id = send();
    await turn('coder', 90_000, () => { h.paseo.agents.get('a-coder')!.timeline.push(toolCall('c1')); totals.ses_a = tokens(2000, 500, 2); });
    const snapshot = await state.snapshot(h.paseo.api, h.team());
    const coder = snapshot.members.find(m => m.label === 'coder')!;
    expect(coder.usage).toContain('2m active');
    expect(coder.task).toMatchObject({ id, usage: expect.stringContaining('1 tool call') });
    const text = state.render(snapshot);
    expect(text).toContain(`${id} used: `);
    expect(text).toContain('total used: ');
    expect(text).toContain('in 1k, out 400');
  });
});

describe('the opencode token source', () => {
  const row = { n: 2, input: 10, output: 20, reasoning: 3, cacheRead: 4, cacheWrite: 5, cost: 0.5 };

  test('reads the totals of the session and its children from the session store', async () => {
    const queries: string[] = [];
    const read = opencodeTokens({ database: () => '/db', run: async (database, query) => { queries.push(`${database}|${query}`); return JSON.stringify([row]); } });
    expect(await read('opencode-team/anthropic/x', 'ses_abc123')).toEqual({ input: 10, output: 20, reasoning: 3, cacheRead: 4, cacheWrite: 5, cost: 0.5 });
    expect(queries[0]).toContain("/db|with recursive s(id) as (select id from session_v2 where id='ses_abc123'");
  });

  test('says nothing for another provider, an id that is not a session id (no SQL from outside), no such session, or a store that cannot be read', async () => {
    let ran = 0;
    const read = opencodeTokens({ run: async () => { ran++; return JSON.stringify([{ ...row, n: 0 }]); } });
    expect(await read('claude-team', 'ses_abc')).toBeUndefined();
    expect(await read('opencode', "ses_x'; drop table session_v2; --")).toBeUndefined();
    expect(ran).toBe(0);
    expect(await read('opencode', 'ses_none')).toBeUndefined();
    expect(await opencodeTokens({ run: async () => { throw new Error('no sqlite3'); } })('opencode', 'ses_abc')).toBeUndefined();
    expect(await opencodeTokens({ run: async () => 'not json' })('opencode', 'ses_abc')).toBeUndefined();
  });
});
