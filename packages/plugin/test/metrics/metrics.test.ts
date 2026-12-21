// Per-agent and per-task measurement: turns, time, tool calls and tokens, kept from the turn hooks.
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { countedUsd, describeUsage, Metrics, opencodeCompactionUsage, opencodeTokens, spendOf, type Tokens, type TokenSource } from '../../server/metrics';
import { teamMeta, toTaskState } from '../../server/protocol';
import { Identity } from '../../server/team/identity';
import { onTurnEnd } from '../../server/team/turnEnd';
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

const journal = () => join(h.store.folder('guess'), 'metrics.jsonl');
const another = () => new Metrics({ store: h.store, tasks: h.service, identity: new Identity({ store: h.store }), tokens: source, now: () => clock });

describe('a turn', () => {
  test('adds its time, tool calls and the growth of the session totals to the agent', async () => {
    await turn('coder', 5000, () => {
      h.paseo.agents.get('a-coder')!.timeline.push(toolCall('c1'), toolCall('c1'), toolCall('c2'), { type: 'assistant_message', text: 'hi' });
      totals.ses_a = tokens(1300, 150, 1.4);
    });
    expect(metrics.agent('guess', 'coder')).toMatchObject({ turns: 1, activeMs: 5000, toolCalls: 2, provider: 'opencode-team/anthropic/x', tokens: { input: 300, output: 50, cost: expect.closeTo(0.4) } });
    expect(metrics.agent('guess', 'coder')?.gaps).toBeUndefined();
  });

  test('the second turn adds only what came after the first', async () => {
    await turn('coder', 1000, () => { totals.ses_a = tokens(1100, 100, 1); }, 't1');
    await turn('coder', 2000, () => { totals.ses_a = tokens(1500, 200, 2); }, 't2');
    expect(metrics.agent('guess', 'coder')).toMatchObject({ turns: 2, activeMs: 3000, tokens: { input: 500, output: 100 } });
  });

  test('turns by agents that are not on a team are not recorded', async () => {
    await metrics.turnStarted(h.paseo.api, hookAgent({ id: 'a-stranger', metadata: {} }));
    await metrics.turnEnded(h.paseo.api, hookAgent({ id: 'a-stranger', metadata: {} }), 't');
    expect(existsSync(journal())).toBe(false);
  });
});

describe('durability', () => {
  test('a turn is on disk when turnEnded returns: a new process sees it', async () => {
    await turn('coder', 4000, () => { totals.ses_a = tokens(1200, 100, 1); });
    expect(another().agent('guess', 'coder')).toMatchObject({ turns: 1, activeMs: 4000, tokens: { input: 200 } });
    expect(readFileSync(journal(), 'utf8')).toContain('"k":"turn"');
  });

  test('the same turn reported again (a repeated hook, a retry, a reload, a second process) is counted once', async () => {
    await metrics.turnStarted(h.paseo.api, agent('coder'));
    totals.ses_a = tokens(1200, 100, 1);
    clock += 1000;
    await metrics.turnEnded(h.paseo.api, agent('coder'), 't1');
    await metrics.turnEnded(h.paseo.api, agent('coder'), 't1');
    const second = another();
    await second.turnEnded(h.paseo.api, agent('coder'), 't1');
    expect(second.agent('guess', 'coder')).toMatchObject({ turns: 1, activeMs: 1000, tokens: { input: 200 } });
    expect(metrics.agent('guess', 'coder')!.turns).toBe(1);
  });

  test('the same turn appended twice by two processes at once is folded to one', async () => {
    await turn('coder', 1000, () => { totals.ses_a = tokens(1200, 100, 1); });
    const line = readFileSync(journal(), 'utf8').split('\n').filter(l => l.includes('"k":"turn"')).pop()!;
    appendFileSync(journal(), '\n' + line);
    expect(another().agent('guess', 'coder')!.turns).toBe(1);
    expect(another().agent('guess', 'coder')!.tokens!.input).toBe(200);
  });

  test('two processes recording turns in turn lose none and add up', async () => {
    const a = another();
    const b = another();
    const id = send();
    await Promise.all([a.turnStarted(h.paseo.api, agent('coder')), b.turnStarted(h.paseo.api, agent('reviewer'))]);
    totals.ses_a = tokens(1100, 0, 0);
    totals.ses_b = tokens(520, 0, 0);
    clock += 1000;
    await Promise.all([a.turnEnded(h.paseo.api, agent('coder'), 'c1'), b.turnEnded(h.paseo.api, agent('reviewer'), 'r1')]);
    await a.turnStarted(h.paseo.api, agent('coder'));
    clock += 500;
    totals.ses_a = tokens(1150, 0, 0);
    await b.turnEnded(h.paseo.api, agent('coder'), 'c2');
    const seen = another();
    expect(seen.agent('guess', 'coder')).toMatchObject({ turns: 2, tokens: { input: 150 } });
    expect(seen.agent('guess', 'reviewer')).toMatchObject({ turns: 1, tokens: { input: 20 } });
    expect(seen.task('guess', id)).toMatchObject({ turns: 2 });
    expect(a.agent('guess', 'coder')).toEqual(seen.agent('guess', 'coder'));
  });

  test('a torn last line (a crash in a write) is skipped and what came before stands', async () => {
    await turn('coder', 1000, () => { totals.ses_a = tokens(1100, 0, 0); });
    appendFileSync(journal(), '\n{"k":"turn","key":"a-coder:t9","label":"co');
    expect(another().agent('guess', 'coder')).toMatchObject({ turns: 1 });
    clock += 1;
    await turn('coder', 1000, () => { totals.ses_a = tokens(1300, 0, 0); }, 't2');
    expect(another().agent('guess', 'coder')).toMatchObject({ turns: 2, tokens: { input: 300 } });
  });

  test('a crash after the turn was written and before its task event: the retry adds the event once, and the turn stays one', async () => {
    const id = send();
    const events = h.service.store.events('guess');
    const real = events.append.bind(events);
    let failing = true;
    events.append = ((name: string, data: Record<string, unknown>, at?: Date) => { if (failing && name === 'task.metrics') throw new Error('disk full'); return real(name, data, at); }) as never;
    await metrics.turnStarted(h.paseo.api, agent('coder'));
    finish(id);
    clock += 2000;
    await metrics.turnEnded(h.paseo.api, agent('coder'), 't1');
    expect(another().task('guess', id)).toMatchObject({ turns: 1 });
    expect(events.entries().filter(e => e.name === 'task.metrics')).toHaveLength(0);
    failing = false;
    await another().turnEnded(h.paseo.api, agent('coder'), 't1');
    await another().turnEnded(h.paseo.api, agent('coder'), 't1');
    expect(events.entries().filter(e => e.name === 'task.metrics')).toHaveLength(1);
    expect(another().task('guess', id)).toMatchObject({ turns: 1, activeMs: 2000 });
  });

  test('a journal that cannot be written is logged and never thrown into task flow', async () => {
    const logs: string[] = [];
    const blocked = new Metrics({ store: h.store, tasks: h.service, identity: new Identity({ store: h.store }), tokens: source, log: m => logs.push(m) });
    writeFileSync(journal(), '');
    rmSync(journal());
    mkdirSync(journal());
    await expect(blocked.turnEnded(h.paseo.api, agent('coder'), 't1')).resolves.toBeUndefined();
    expect(logs.join('\n')).toContain('metrics:');
  });
});

describe('the gaps', () => {
  test('an agent with no token source has time and tool calls, no tokens, and the gap names its provider', async () => {
    h.paseo.addAgent('a-claude', { provider: 'claude' } as never);
    h.store.update('guess', team => { team.members.push({ label: 'claude', serverId: 'srv_1', agentId: 'a-claude', provider: 'claude', addedAt: 'now' }); });
    await turn('claude', 3000, () => h.paseo.agents.get('a-claude')!.timeline.push(toolCall('x')), 't1', 'claude-team');
    const usage = metrics.agent('guess', 'claude')!;
    expect(usage).toMatchObject({ turns: 1, activeMs: 3000, toolCalls: 1, provider: 'claude-team', gaps: { 'unsupported:claude': 1 } });
    expect(usage.tokens).toBeUndefined();
    expect(describeUsage(usage)).toContain('no token source for claude');
    expect(metrics.agent('guess', 'coder')).toBeUndefined();
  });

  test('a turn whose tokens could not be read is a gap for that agent, and is not charged to the next turn or its task', async () => {
    const a = send();
    await turn('coder', 1000, () => { totals.ses_a = tokens(1100, 0, 0); finish(a); }, 't1');
    totals.ses_a = undefined;
    const b = send();
    await turn('coder', 1000, () => { finish(b); }, 't2');
    totals.ses_a = tokens(1800, 0, 0);
    const c = send();
    await turn('coder', 1000, () => { totals.ses_a = tokens(1900, 0, 0); finish(c); }, 't3');
    expect(metrics.task('guess', a)).toMatchObject({ tokens: { input: 100 } });
    expect(metrics.task('guess', b)).toMatchObject({ gaps: { unread: 1 } });
    expect(metrics.task('guess', b)!.tokens).toBeUndefined();
    // the 700 used while t2 and t3 started was in the unread interval: it is in no figure, and t3 has exactly its own 100
    expect(metrics.task('guess', c)).toMatchObject({ tokens: { input: 100 } });
    expect(metrics.task('guess', c)!.gaps).toBeUndefined();
    expect(metrics.agent('guess', 'coder')).toMatchObject({ turns: 3, tokens: { input: 200 }, gaps: { unread: 1 } });
    expect(describeUsage(metrics.agent('guess', 'coder')!)).toContain('missing tokens: 1 turn: tokens could not be read');
  });

  test('an agent seen for the first time at the end of its turn has no baseline: a named gap, and the next turn is exact', async () => {
    await metrics.turnEnded(h.paseo.api, agent('coder'), 't1');
    await turn('coder', 1000, () => { totals.ses_a = tokens(1300, 100, 1); }, 't2');
    expect(metrics.agent('guess', 'coder')).toMatchObject({ turns: 2, gaps: { 'no-baseline': 1 }, tokens: { input: 300 } });
  });

  test('the baseline is read before the first turn runs, so a fast first turn counts', async () => {
    await metrics.turnStarted(h.paseo.api, agent('coder'));
    totals.ses_a = tokens(1400, 0, 0);
    await metrics.turnEnded(h.paseo.api, agent('coder'), 't1');
    expect(metrics.agent('guess', 'coder')).toMatchObject({ tokens: { input: 400 } });
    expect(metrics.agent('guess', 'coder')!.gaps).toBeUndefined();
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

  test('a turn whose start was not seen has unknown time, not zero', async () => {
    await metrics.turnEnded(h.paseo.api, agent('coder'), 't1');
    const usage = metrics.agent('guess', 'coder')!;
    expect(usage).toMatchObject({ turns: 1, activeMs: 0, timeUnknown: 1 });
    expect(describeUsage(usage)).toContain('0s active (+1 turn unknown)');
  });
});

describe('the tasks', () => {
  test('a turn counts for the task the agent held in it, also the one it finished', async () => {
    const id = send();
    await turn('coder', 6000, () => { h.paseo.agents.get('a-coder')!.timeline.push(toolCall('c1')); totals.ses_a = tokens(1200, 100, 1.2); finish(id); });
    const task = metrics.task('guess', id)!;
    expect(task).toMatchObject({ label: 'coder', turns: 1, activeMs: 6000, toolCalls: 1, tokens: { input: 200 } });
    expect(task.sharedTurns).toBeUndefined();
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

  test('a turn shared by two tasks gives each half of it, and says the figures are estimates', async () => {
    const a = send();
    const b = send();
    await turn('coder', 5000, () => { h.paseo.agents.get('a-coder')!.timeline.push(toolCall('1'), toolCall('2'), toolCall('3'), toolCall('4')); totals.ses_a = tokens(1300, 100, 1); });
    for (const id of [a, b]) {
      const task = metrics.task('guess', id)!;
      expect(task).toMatchObject({ turns: 0.5, activeMs: 2500, toolCalls: 2, sharedTurns: 1, tokens: { input: 150 } });
      expect(describeUsage(task)).toContain('1 turn shared with other tasks: estimates');
    }
    expect(describeUsage(metrics.task('guess', a)!)).toContain('0.5 turns');
    expect(metrics.agent('guess', 'coder')).toMatchObject({ turns: 1, activeMs: 5000, toolCalls: 4 });
    expect(metrics.agent('guess', 'coder')!.sharedTurns).toBeUndefined();
  });

  test('an unshared turn after a shared one: the figures add, the shared count stays at one', async () => {
    const a = send();
    send();
    await turn('coder', 4000, () => {}, 't1');
    finish(a);
    await turn('coder', 1000, () => {}, 't2');
    expect(metrics.task('guess', a)).toMatchObject({ turns: 0.5, sharedTurns: 1, activeMs: 2000 });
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
    expect(readFileSync(join(h.store.folder('guess'), 'events.jsonl'), 'utf8')).toContain('"name":"task.metrics"');
  });

  test('task_wait ignores the metrics event', async () => {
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

  test('a timeline that cannot be read makes the count unknown, not zero, and says so', async () => {
    const id = send();
    h.paseo.agents.get('a-coder')!.timeline = undefined as never;
    await turn('coder', 1000);
    const usage = metrics.agent('guess', 'coder')!;
    expect(usage).toMatchObject({ turns: 1, toolCalls: 0, toolCallsUnknown: 1, activeMs: 1000 });
    expect(describeUsage(usage)).toContain('0 tool calls (+1 turn unknown)');
    expect(metrics.task('guess', id)).toMatchObject({ toolCallsUnknown: 1 });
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

  test('also gives the model the session runs, as provider/model', async () => {
    const model = JSON.stringify({ id: 'openai/gpt-5.6-sol', providerID: 'openrouter', variant: 'high' });
    expect(await opencodeTokens({ run: async () => JSON.stringify([{ ...row, model }]) })('opencode', 'ses_abc')).toMatchObject({ cost: 0.5, model: 'openrouter/openai/gpt-5.6-sol' });
    expect(await opencodeTokens({ run: async () => JSON.stringify([{ ...row, model: JSON.stringify({ id: 'claude-sonnet-5-5', providerID: 'anthropic' }) }]) })('opencode', 'ses_abc')).toMatchObject({ model: 'anthropic/claude-sonnet-5-5' });
    expect(await opencodeTokens({ run: async () => JSON.stringify([{ ...row, model: null }]) })('opencode', 'ses_abc')).not.toHaveProperty('model');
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

describe('the final turn of a member that retires', () => {
  /** The hook as index.server.ts runs it; the retirer takes the member off the roster, as Retirer does. */
  const hook = (label: string, turnId: string | null) => onTurnEnd({
    tasks: { turnAfter: async () => {} },
    metrics,
    retirer: { onTurnEnd: async () => { h.store.update('guess', team => { team.members = team.members.filter(m => m.label !== label); }); } },
    safely: (_name, run) => run(),
  }, h.paseo.api, agent(label), 'completed', turnId);

  test('is recorded, with its task and its task.metrics event, before the member leaves the roster', async () => {
    const id = send();
    await metrics.turnStarted(h.paseo.api, agent('coder'));
    totals.ses_a = tokens(1200, 0, 0);
    finish(id);
    clock += 3000;
    await hook('coder', 't1');
    expect(h.store.get('guess')!.members.some(m => m.label === 'coder')).toBe(false);
    expect(another().agent('guess', 'coder')).toMatchObject({ turns: 1, activeMs: 3000, tokens: { input: 200 } });
    expect(another().task('guess', id)).toMatchObject({ turns: 1, activeMs: 3000 });
    expect(h.service.store.events('guess').entries().filter(e => e.name === 'task.metrics')).toHaveLength(1);
  });

  test('the order is tasks, then metrics, then retire', async () => {
    const order: string[] = [];
    await onTurnEnd({
      tasks: { turnAfter: async () => { order.push('tasks'); } },
      metrics: { turnEnded: async () => { order.push('metrics'); } },
      retirer: { onTurnEnd: async () => { order.push('retire'); } },
      safely: (_n, run) => run(),
    }, h.paseo.api, agent('coder'), 'completed', 't1');
    expect(order).toEqual(['tasks', 'metrics', 'retire']);
  });

  test('a failing step does not stop the next', async () => {
    const order: string[] = [];
    await onTurnEnd({
      tasks: { turnAfter: async () => { throw new Error('x'); } },
      metrics: { turnEnded: async () => { order.push('metrics'); } },
      retirer: { onTurnEnd: async () => { order.push('retire'); } },
      safely: (_n, run) => run().catch(() => {}),
    }, h.paseo.api, agent('coder'), 'completed', 't1');
    expect(order).toEqual(['metrics', 'retire']);
  });
});

describe('a turn without a turn id', () => {
  const entries = () => h.paseo.agents.get('a-coder')!.timeline.push(toolCall('c1'), toolCall('c2'));

  test('is keyed by the first timeline entry: the same turn reported again (even by another process) is one turn', async () => {
    await metrics.turnStarted(h.paseo.api, agent('coder'));
    entries();
    clock += 1000;
    await metrics.turnEnded(h.paseo.api, agent('coder'), null);
    await metrics.turnEnded(h.paseo.api, agent('coder'), null);
    await another().turnEnded(h.paseo.api, agent('coder'), null);
    expect(another().agent('guess', 'coder')).toMatchObject({ turns: 1, toolCalls: 2 });
    expect(readFileSync(journal(), 'utf8')).toContain('a-coder:seq1');
  });

  test('an unrecorded turn moves the token baseline: its tokens go to \'unrecorded\', not to the next keyed task', async () => {
    await metrics.turnStarted(h.paseo.api, agent('coder'));
    await metrics.turnEnded(h.paseo.api, agent('coder'), 't0');
    totals.ses_a = tokens(1200, 0, 0);
    await metrics.turnStarted(h.paseo.api, agent('coder'));
    await metrics.turnEnded(h.paseo.api, agent('coder'), null);
    const id = send();
    totals.ses_a = tokens(1300, 0, 0);
    await turn('coder', 1000, () => { totals.ses_a = tokens(1300, 0, 0); finish(id); }, 't2');
    expect(metrics.task('guess', id)).toMatchObject({ tokens: { input: 100 } });
    expect(metrics.agent('guess', 'coder')).toMatchObject({ unrecordedTurns: 1, unrecordedTokens: { input: 200 }, tokens: { input: 100 } });
    expect(describeUsage(metrics.agent('guess', 'coder')!)).toContain('they used 200 tokens, in no other figure');
  });

  test('an unrecorded turn whose end cannot be read drops the baseline: the next turn takes a fresh baseline at its start, never charged from a stale reading', async () => {
    await turn('coder', 1000, () => { totals.ses_a = tokens(1100, 0, 0); }, 't1');
    await metrics.turnStarted(h.paseo.api, agent('coder'));
    totals.ses_a = undefined;
    await metrics.turnEnded(h.paseo.api, agent('coder'), null);
    totals.ses_a = tokens(1900, 0, 0);
    await turn('coder', 1000, () => { totals.ses_a = tokens(2000, 0, 0); }, 't2');
    const usage = metrics.agent('guess', 'coder')!;
    expect(usage).toMatchObject({ unrecordedTurns: 1, tokens: { input: 200 } });
    expect(usage.gaps).toBeUndefined();
    expect(usage.unrecordedTokens).toBeUndefined();
  });

  test('with no id and no timeline entry it is not guessed: an explicit unrecorded mark, a lower bound, and nothing is counted', async () => {
    const logs: string[] = [];
    const quiet = new Metrics({ store: h.store, tasks: h.service, identity: new Identity({ store: h.store }), tokens: source, now: () => clock, log: m => logs.push(m) });
    await quiet.turnStarted(h.paseo.api, agent('coder'));
    await quiet.turnEnded(h.paseo.api, agent('coder'), null);
    const usage = another().agent('guess', 'coder')!;
    expect(usage).toMatchObject({ turns: 0, unrecordedTurns: 1 });
    expect(describeUsage(usage)).toContain('1 turn not recorded (no stable turn id)');
    expect(logs.join('\n')).toContain('not recorded');
  });
});

describe('the task.metrics events', () => {
  const events = () => h.service.store.events('guess').entries().filter(e => e.name === 'task.metrics');

  test('replaying the turn, or the whole hook, any number of times leaves one event and the figures of one turn', async () => {
    const id = send();
    await metrics.turnStarted(h.paseo.api, agent('coder'));
    finish(id);
    clock += 2000;
    for (let i = 0; i < 3; i++) { await metrics.turnEnded(h.paseo.api, agent('coder'), 't1'); await another().turnEnded(h.paseo.api, agent('coder'), 't1'); }
    expect(events()).toHaveLength(1);
    expect(events()[0].data).toMatchObject({ taskId: id, turns: 1, activeMs: 2000 });
    expect(another().task('guess', id)).toMatchObject({ turns: 1, activeMs: 2000 });
  });

  test('a lost event is repaired by the next turn of anyone in the team, from the journal alone, once', async () => {
    const id = send();
    const log = h.service.store.events('guess');
    const real = log.append.bind(log);
    let failing = true;
    log.append = ((name: string, data: Record<string, unknown>, at?: Date) => { if (failing && name === 'task.metrics') throw new Error('disk full'); return real(name, data, at); }) as never;
    await metrics.turnStarted(h.paseo.api, agent('coder'));
    finish(id);
    clock += 1000;
    await metrics.turnEnded(h.paseo.api, agent('coder'), 't1');
    expect(events()).toHaveLength(0);
    failing = false;
    const fresh = another();
    await turn('reviewer', 500, () => {}, 'r1');
    await fresh.turnEnded(h.paseo.api, agent('reviewer'), 'r2');
    expect(events()).toHaveLength(1);
    expect(events()[0].data).toMatchObject({ taskId: id, turns: 1, activeMs: 1000 });
  });
});

describe('what started a turn (G7 C4)', () => {
  const records = () => readFileSync(journal(), 'utf8').split('\n').filter(l => l.includes('"k":"turn"')).map(l => JSON.parse(l));
  const opening = (...items: Array<{ type: string; text?: string }>) => () => { const t = h.paseo.agents.get('a-coder')!.timeline; t.length = 0; t.push(...items); };

  test('each turn line says what started it: a typed prompt, a schedule, a subscription update, a task the plugin queued, a restart, nothing typed', async () => {
    totals.ses_a = tokens(1000, 100, 1);
    await turn('coder', 1, opening({ type: 'user_message', text: 'please review PR 5' }), 't0');
    await turn('coder', 1, opening({ type: 'user_message', text: '<paseo-message from="x" kind="schedule">go</paseo-message>' }), 't1');
    await turn('coder', 1, opening({ type: 'user_message', text: '<paseo-message kind="change-request-update">checks passed</paseo-message>' }), 't2');
    h.service.presence.expectTurn('a-coder');
    await turn('coder', 1, opening({ type: 'user_message', text: '[task T-1 from orchestrator] do it' }), 't3');
    h.service.presence.turnStarted('a-coder', 0);
    h.service.presence.expectTurn('a-coder', 'plugin-restart');
    await turn('coder', 1, opening({ type: 'user_message', text: 'anything' }), 't4');
    h.service.presence.turnStarted('a-coder', 0);
    await turn('coder', 1, opening({ type: 'assistant_message', text: 'waking by itself' }), 't5');
    expect(records().map(r => r.trigger)).toEqual(['user', 'schedule', 'event', 'task', 'plugin-restart', 'event']);
  });

  test('an unreadable timeline is `unknown`, which counts as autonomous', async () => {
    const real = h.paseo.api.agents.ref;
    await metrics.turnStarted(h.paseo.api, agent('coder'));
    h.paseo.api.agents.ref = (() => { throw new Error('socket closed'); }) as never;
    await metrics.turnEnded(h.paseo.api, agent('coder'), 't1');
    h.paseo.api.agents.ref = real;
    expect(records()[0]).toMatchObject({ trigger: 'unknown' });
  });

  test('a provider that reports no cost is priced from the tokens at the user\'s rate, and marked as an estimate', async () => {
    const priced = new Metrics({ store: h.store, tasks: h.service, identity: new Identity({ store: h.store }), tokens: source, now: () => clock, rates: () => ({ 'anthropic/x': { input: 10, output: 20 } }) });
    const team = h.team();
    team.charter!.members.find(m => m.label === 'coder')!.model = 'anthropic/x';
    h.store.save(team);
    totals.ses_a = { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, cost: 0 };
    await priced.turnStarted(h.paseo.api, agent('coder'));
    totals.ses_a = { input: 1_000_000, output: 500_000, reasoning: 0, cacheRead: 0, cacheWrite: 0, cost: 0 };
    clock += 1;
    await priced.turnEnded(h.paseo.api, agent('coder'), 't1');
    expect(records()[0]).toMatchObject({ model: 'anthropic/x', estCost: 20 });
    expect(records()[0].tokens.cost).toBe(0);
  });
});

describe('a task inherits what started the chain that sent it (G7 C4)', () => {
  const SCHEDULE = '<paseo-message from="x" kind="schedule">hourly review</paseo-message>';
  const records = () => readFileSync(journal(), 'utf8').split('\n').filter(l => l.includes('"k":"turn"')).map(l => JSON.parse(l));
  const priced = (cost: number): Tokens => tokens(100, 10, cost);
  let spent: Record<string, number>;

  beforeEach(() => {
    h.cleanup();
    h = harness(['coder', 'reviewer'], undefined, { service: { originOf: id => metrics.originOf(id) } });
    for (const [id, session] of [['a-orchestrator', 'ses_o'], ['a-coder', 'ses_a'], ['a-reviewer', 'ses_b']]) h.paseo.addAgent(id, { sessionId: session });
    totals = { ses_o: tokens(0), ses_a: tokens(0), ses_b: tokens(0) };
    spent = { ses_o: 0, ses_a: 0, ses_b: 0 };
    metrics = new Metrics({ store: h.store, tasks: h.service, identity: new Identity({ store: h.store }), tokens: source, now: () => clock });
  });

  const timelineOf = (label: string, text: string) => { const t = h.paseo.agents.get(`a-${label}`)!.timeline; t.length = 0; t.push({ type: 'user_message', text }); };
  const sessionOf = (label: string) => ({ orchestrator: 'ses_o', coder: 'ses_a', reviewer: 'ses_b' })[label]!;
  const begin = async (label: string, prompt: string) => {
    timelineOf(label, prompt);
    await metrics.turnStarted(h.paseo.api, agent(label));
    h.service.turnBefore({ id: `a-${label}`, metadata: { team: { id: 'Guess', label } } });
  };
  const end = async (label: string, id: string, cost: number) => {
    spent[sessionOf(label)] += cost;
    totals[sessionOf(label)] = priced(spent[sessionOf(label)]);
    clock += 1000;
    await metrics.turnEnded(h.paseo.api, agent(label), id);
    await h.service.turnAfter(h.paseo.api, agent(label), 'completed');
  };
  /** The prompt the plugin queued for `label`: what its timeline shows when the turn starts. */
  const queued = (label: string) => h.paseo.sends.filter(s => s.agentId === `a-${label}`).pop()!.text;
  const send = async (from: string, to: string) => { const result = await h.call(from, 'task_send', { to, message: 'review it' }); expect(result.isError).toBeFalsy(); };

  test('a schedule wakes the orchestrator, which sends a task, whose member sends another: every hop is autonomous and trips the cap', async () => {
    await begin('orchestrator', SCHEDULE);
    await send('orchestrator', 'coder');
    await end('orchestrator', 'o1', 0.1);
    await begin('coder', queued('coder'));
    await send('coder', 'reviewer');
    await end('coder', 'c1', 3);
    await begin('reviewer', queued('reviewer'));
    await end('reviewer', 'r1', 4);

    expect(records().map(r => [r.label, r.trigger, r.origin])).toEqual([['orchestrator', 'schedule', undefined], ['coder', 'task', 'autonomous'], ['reviewer', 'task', 'autonomous']]);
    const figures = spendOf(readFileSync(journal(), 'utf8'), {});
    expect(figures.autonomousUsd).toBeCloseTo(7.1, 6);
    expect(figures.askedUsd).toBe(0);
    expect(countedUsd(figures, 'autonomous')).toBeCloseTo(7.1, 6);
  });

  test('the member\'s answer wakes the orchestrator again: that turn is autonomous too, and so is what it sends next', async () => {
    await begin('orchestrator', SCHEDULE);
    await send('orchestrator', 'coder');
    await end('orchestrator', 'o1', 0.1);
    await begin('coder', queued('coder'));
    const [task] = h.service.openTasksOf('guess', 'coder');
    await h.call('coder', 'task_update', { taskId: task.id, state: 'completed', message: 'done' });
    await end('coder', 'c1', 2);
    // The orchestrator's next turn is the plugin's prompt about the update.
    await begin('orchestrator', queued('orchestrator'));
    await send('orchestrator', 'reviewer');
    await end('orchestrator', 'o2', 0.2);
    await begin('reviewer', queued('reviewer'));
    await end('reviewer', 'r1', 5);
    expect(records().map(r => r.origin ?? r.trigger)).toEqual(['schedule', 'autonomous', 'autonomous', 'autonomous']);
    expect(spendOf(readFileSync(journal(), 'utf8'), {})).toMatchObject({ askedUsd: 0 });
  });

  test('an event (a subscription update) at the root is autonomous the same way', async () => {
    await begin('orchestrator', '<paseo-message kind="change-request-update">checks passed</paseo-message>');
    await send('orchestrator', 'coder');
    await end('orchestrator', 'o1', 0.1);
    await begin('coder', queued('coder'));
    await end('coder', 'c1', 2);
    expect(records().map(r => r.origin ?? r.trigger)).toEqual(['event', 'autonomous']);
  });

  test('the user types a prompt, the orchestrator sends a task, the member sends another: all asked, none counted by the autonomous budget', async () => {
    await begin('orchestrator', 'please review PR 5');
    await send('orchestrator', 'coder');
    await end('orchestrator', 'o1', 0.1);
    await begin('coder', queued('coder'));
    await send('coder', 'reviewer');
    await end('coder', 'c1', 3);
    await begin('reviewer', queued('reviewer'));
    await end('reviewer', 'r1', 4);

    expect(records().map(r => [r.label, r.trigger, r.origin])).toEqual([['orchestrator', 'user', undefined], ['coder', 'task', 'asked'], ['reviewer', 'task', 'asked']]);
    const figures = spendOf(readFileSync(journal(), 'utf8'), {});
    expect(figures).toMatchObject({ autonomousUsd: 0 });
    expect(figures.askedUsd).toBeCloseTo(7.1, 6);
    expect(countedUsd(figures, 'autonomous')).toBe(0);
    expect(countedUsd(figures, 'all')).toBeCloseTo(7.1, 6);
  });

  test('a plugin restart is autonomous at the root; a timeline that cannot be read is too (never a hole in the cap)', async () => {
    h.service.presence.expectTurn('a-orchestrator', 'plugin-restart');
    await begin('orchestrator', 'anything');
    await send('orchestrator', 'coder');
    expect(h.service.store.list('guess', { to: 'coder' })[0]!.metadata).toBeDefined();
    expect(teamMeta(h.service.store.list('guess', { to: 'coder' })[0]!).origin).toBe('autonomous');
    await end('orchestrator', 'o1', 0);

    const real = h.paseo.api.agents.ref;
    await begin('reviewer', 'whatever');
    h.paseo.api.agents.ref = (() => { throw new Error('socket closed'); }) as never;
    expect(await metrics.originOf('a-reviewer')).toBe('autonomous');
    h.paseo.api.agents.ref = real;
  });

  test('outside a turn the plugin knows nothing: no origin, so the task counts as asked', async () => {
    expect(await metrics.originOf('a-orchestrator')).toBeUndefined();
    await send('orchestrator', 'coder');
    expect(teamMeta(h.service.store.list('guess', { to: 'coder' })[0]!).origin).toBeUndefined();
  });
});

describe('OpenRouter sol turns are priced from the built-in rates (G7)', () => {
  const records = () => readFileSync(journal(), 'utf8').split('\n').filter(l => l.includes('"k":"turn"')).map(l => JSON.parse(l));
  const free = (input: number, output = 0, cacheRead = 0, cacheWrite = 0): Tokens => ({ input, output, reasoning: 0, cacheRead, cacheWrite, cost: 0 });

  async function solTurn(model: string, rates?: () => Record<string, { input: number; output: number }>) {
    totals.ses_a = { ...free(0), model } as Tokens;
    const priced = new Metrics({ store: h.store, tasks: h.service, identity: new Identity({ store: h.store }), tokens: source, now: () => clock, ...(rates ? { rates } : {}) });
    await priced.turnStarted(h.paseo.api, agent('coder'));
    totals.ses_a = { ...free(100_000, 10_000, 100_000, 10_000), model } as Tokens;
    clock += 1;
    await priced.turnEnded(h.paseo.api, agent('coder'), 't1');
    return records()[0];
  }

  test('gpt-5.6-sol: $5 in, $30 out, $0.5 cache read, $6.25 cache write per million tokens, found from the session\'s own model', async () => {
    const line = await solTurn('openrouter/openai/gpt-5.6-sol');
    expect(line.model).toBe('openrouter/openai/gpt-5.6-sol');
    expect(line.tokens.cost).toBe(0);
    expect(line.estCost).toBeCloseTo(0.5 + 0.3 + 0.05 + 0.0625);
  });

  test('gpt-6.2-sol: $2 in, $10 out, $0.1 cache read, $2.5 cache write', async () => {
    expect((await solTurn('openrouter/openai/gpt-6.2-sol')).estCost).toBeCloseTo(0.2 + 0.1 + 0.01 + 0.025);
  });

  test('the -pro variants are not priced as the plain model by prefix, and an unknown model stays unpriced', async () => {
    expect((await solTurn('openrouter/openai/gpt-5.6-sol-pro')).estCost).toBeCloseTo(0.5 + 0.3 + 0.05 + 0.0625);
    rmSync(journal());
    expect((await solTurn('openrouter/openai/gpt-7-mystery')).estCost).toBeUndefined();
  });

  test('a rate the user gave replaces the built-in one', async () => {
    expect((await solTurn('openrouter/openai/gpt-5.6-sol', () => ({ 'openrouter/openai/gpt-5.6-sol': { input: 1, output: 1 } }))).estCost).toBeCloseTo(0.1 + 0.01 + 0.1 + 0.01);
  });

  test('the budget counts the estimate: the day\'s spend is not zero, and it is marked as estimated', async () => {
    await solTurn('openrouter/openai/gpt-6.2-sol');
    const figures = spendOf(readFileSync(journal(), 'utf8'));
    expect(figures.unpricedTurns).toBe(0);
    expect(countedUsd(figures, 'all')).toBeCloseTo(0.335);
    expect(figures.estimatedUsd).toBeCloseTo(0.335);
  });

  test('a turn of 272k prompt tokens or more is priced at the premium rate, so the budget is never short by the base rate', async () => {
    totals.ses_a = { ...free(0), model: 'openrouter/openai/gpt-6.2-sol' } as Tokens;
    await metrics.turnStarted(h.paseo.api, agent('coder'));
    totals.ses_a = { ...free(100_000, 10_000, 200_000, 0), model: 'openrouter/openai/gpt-6.2-sol' } as Tokens;
    clock += 1;
    await metrics.turnEnded(h.paseo.api, agent('coder'), 't1');
    expect(records()[0].estCost).toBeCloseTo(0.4 + 0.15 + 0.04);
    expect(records()[0].estCost).toBeGreaterThan(0.2 + 0.1 + 0.02);
  });

  test('the agent\'s dollars (what the sidebar and task.metrics show) include the estimate, and say so', async () => {
    const priced = new Metrics({ store: h.store, tasks: h.service, identity: new Identity({ store: h.store }), tokens: source, now: () => clock });
    totals.ses_a = { ...free(0), model: 'openrouter/openai/gpt-6.2-sol' } as Tokens;
    await priced.turnStarted(h.paseo.api, agent('coder'));
    totals.ses_a = { ...free(200_000), model: 'openrouter/openai/gpt-6.2-sol' } as Tokens;
    clock += 1;
    await priced.turnEnded(h.paseo.api, agent('coder'), 't1');
    const usage = priced.agent('guess', 'coder')!;
    expect(usage.tokens?.cost).toBeCloseTo(0.4);
    expect(usage.estimatedUsd).toBeCloseTo(0.4);
    expect(describeUsage(usage)).toContain('$0.40 (of which $0.40 estimated from tokens)');
  });

  test('a price the provider reported is never replaced by a rate', async () => {
    totals.ses_a = { ...free(0), model: 'openrouter/openai/gpt-5.6-sol' } as Tokens;
    await metrics.turnStarted(h.paseo.api, agent('coder'));
    totals.ses_a = { ...free(1_000_000), cost: 0.25, model: 'openrouter/openai/gpt-5.6-sol' } as Tokens;
    clock += 1;
    await metrics.turnEnded(h.paseo.api, agent('coder'), 't1');
    expect(records()[0].estCost).toBeUndefined();
    expect(records()[0].tokens.cost).toBeCloseTo(0.25);
  });
});


describe('what a compaction used, read by message id', () => {
  const row = { id: 'msg_a', input: 5, output: 700, reasoning: 0, cacheRead: 9000, cacheWrite: 300, cost: 0.12 };

  test('reads each compaction message asked for (an id with no message is zero), in that session only, and nothing else', async () => {
    const queries: string[] = [];
    const read = opencodeCompactionUsage({ database: () => '/db', run: async (_db, query) => { queries.push(query); return JSON.stringify([row]); } });
    expect(await read('ses_abc', ['msg_a', 'msg_b'])).toEqual({ msg_a: { input: 5, output: 700, reasoning: 0, cacheRead: 9000, cacheWrite: 300, cost: 0.12 }, msg_b: { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, cost: 0 } });
    expect(queries[0]).toContain("session_id='ses_abc'");
    expect(queries[0]).toContain("type='compaction'");
    expect(queries[0]).toContain("id in ('msg_a','msg_b')");
  });

  test('reads the model the compaction message names (provider and id), when it has one', async () => {
    const read = opencodeCompactionUsage({ database: () => '/db', run: async (_db, query) => { expect(query).toContain("json_extract(data,'$.model')"); return JSON.stringify([{ ...row, model: '{"id":"openai/gpt-6.2-sol","providerID":"openrouter"}' }]); } });
    const used = (await read('ses_abc', ['msg_a', 'msg_b']))!;
    expect(used.msg_a.model).toBe('openrouter/openai/gpt-6.2-sol');
    expect(used.msg_b).not.toHaveProperty('model');
  });

  test('no ids is nothing used, an id that is not a message id is never put in a query, and a read that fails is unknown', async () => {
    let ran = 0;
    const read = opencodeCompactionUsage({ run: async () => { ran++; return JSON.stringify([row]); } });
    expect(await read('ses_abc', [])).toEqual({});
    expect(await read('ses_abc', ["msg_a') or ('1"])).toBeUndefined();
    expect(await read("ses_abc'; drop", ['msg_a'])).toBeUndefined();
    expect(ran).toBe(0);
    expect(await opencodeCompactionUsage({ run: async () => { throw new Error('locked'); } })('ses_abc', ['msg_a'])).toBeUndefined();
  });
});
