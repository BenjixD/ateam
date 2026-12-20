// Compaction at idle (G7): an always-on team's member that ends a turn with a large context is compacted while the cache is warm.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { IdleCompactor, NotIdleError, type SessionContext } from '../../server/compaction';
import { countedUsd, Metrics, spendOf, type Tokens } from '../../server/metrics';
import { toTaskState } from '../../server/protocol';
import { Identity } from '../../server/team/identity';
import { onTurnEnd } from '../../server/team/turnEnd';
import { hookAgent } from '../helpers/fakes';
import { harness, member, type Harness } from '../helpers/tasks';

let h: Harness;
let clock: number;
let totals: Tokens & { model?: string };
let context: SessionContext;
let compacts: string[];
let compactError: Error | undefined;
let metrics: Metrics;
let compactor: IdleCompactor;
let logs: string[];
let beforeRequest: (() => void) | undefined;

const agent = (label = 'coder', provider = 'opencode-team/anthropic/x') => hookAgent({ id: `a-${label}`, provider, metadata: { team: { id: 'Guess', label } } });
const tokens = (input: number, output = 0, cost = 0, cacheRead = 0): Tokens => ({ input, output, reasoning: 0, cacheRead, cacheWrite: 0, cost });
const alwaysOn = (extra: Record<string, unknown> = {}) => h.store.update('guess', team => { team.alwaysOn = { dailyBudget: 5, since: '2026-12-01T00:00:00Z', budgetCounts: 'all', ...extra } as never; });
/** A turn of the member: the baseline the compaction's tokens are measured from. */
async function turn(turnId: string, grow: () => void = () => {}) {
  await metrics.turnStarted(h.paseo.api, agent());
  grow();
  clock += 1;
  await metrics.turnEnded(h.paseo.api, agent(), turnId);
}
const journal = () => (existsSync(join(h.store.folder('guess'), 'metrics.jsonl')) ? readFileSync(join(h.store.folder('guess'), 'metrics.jsonl'), 'utf8') : '').split('\n').filter(l => l.includes('"k":"turn"')).map(l => JSON.parse(l));

/** What opencode does when asked: the compaction appears as running, then completed, and the session's totals grow by what it cost. */
function build(options: { finishes?: boolean } = {}) {
  compactor = new IdleCompactor({
    identity: new Identity({ store: h.store }),
    openTasks: teamId => h.service.store.list(teamId),
    context: async () => context,
    compact: async (session, guard) => {
      beforeRequest?.();
      if (guard && !guard()) throw new NotIdleError();
      if (compactError) throw compactError;
      compacts.push(session);
      context = { ...context, compaction: { id: 'msg_c1', seq: (context.assistantSeq ?? 0) + 2, status: 'running' } };
      if (options.finishes !== false) {
        totals = { ...totals, input: totals.input + 700, output: totals.output + 200, cost: totals.cost + 0.25 };
        context = { ...context, compaction: { ...context.compaction!, status: 'completed' } };
      }
      return { id: 'msg_c1' };
    },
    record: (paseo, a, compaction) => metrics.compactionEnded(paseo, a, compaction),
    team: id => h.store.get(id),
    log: m => logs.push(m),
    now: () => clock,
    sleep: async ms => { clock += ms; },
    pollMs: 1000,
    waitMs: 5000,
  });
}

beforeEach(() => {
  clock = Date.now();
  logs = [];
  beforeRequest = undefined;
  compacts = [];
  compactError = undefined;
  totals = tokens(1000, 100, 1);
  context = { promptTokens: 80_000, assistantSeq: 10 };
  h = harness(['coder', 'other'], [member('coder'), member('other')]);
  h.paseo.addAgent('a-coder', { sessionId: 'ses_a', provider: 'opencode-team' });
  h.paseo.addAgent('a-other', { sessionId: 'ses_b', provider: 'opencode-team' });
  metrics = new Metrics({ store: h.store, tasks: h.service, identity: new Identity({ store: h.store }), tokens: async () => totals, now: () => clock });
  build();
});
afterEach(() => h?.cleanup());

describe('when it compacts', () => {
  test('an always-on member that ends a turn above the threshold is compacted, once, and the compaction is a turn in the metrics', async () => {
    alwaysOn();
    await turn('t1');
    expect(await compactor.afterTurn(h.paseo.api, agent(), 'completed')).toBe('compacted');
    expect(compacts).toEqual(['ses_a']);
    const line = journal().at(-1);
    expect(line).toMatchObject({ trigger: 'compaction', label: 'coder', tasks: [], key: 'a-coder:compaction:msg_c1' });
    expect(line.tokens).toMatchObject({ input: 700, output: 200, cost: expect.closeTo(0.25) });
  });

  test('the compaction counts as an autonomous turn in the spend, and the next turn is not charged for it', async () => {
    alwaysOn();
    await turn('t1', () => { totals = tokens(2000, 100, 2); });
    await compactor.afterTurn(h.paseo.api, agent(), 'completed');
    await turn('t2', () => { totals = { ...totals, input: totals.input + 50, cost: totals.cost + 0.5 }; });
    const lines = journal();
    expect(lines.map(l => l.trigger).filter(t => t === 'compaction')).toHaveLength(1);
    expect(lines.at(-1).tokens).toMatchObject({ input: 50, cost: expect.closeTo(0.5) });
    const compaction = JSON.stringify(lines.find(l => l.trigger === 'compaction'));
    expect(spendOf(compaction)).toMatchObject({ autonomousUsd: expect.closeTo(0.25), askedUsd: 0, unpricedTurns: 0 });
    expect(countedUsd(spendOf(compaction), 'autonomous')).toBeCloseTo(0.25);
  });

  test('the threshold is the team\'s `compactAt`', async () => {
    alwaysOn({ compactAt: 100_000 });
    expect(await compactor.afterTurn(h.paseo.api, agent(), 'completed')).toBe('skipped');
    alwaysOn({ compactAt: 50_000 });
    expect(await compactor.afterTurn(h.paseo.api, agent(), 'completed')).toBe('compacted');
  });

  test('the compaction of a sol model is priced from the rates, since OpenRouter reports $0', async () => {
    alwaysOn();
    totals = { ...tokens(0), model: 'openrouter/openai/gpt-6.2-sol' };
    await turn('t1', () => { totals = { ...tokens(200_000), model: 'openrouter/openai/gpt-6.2-sol' }; });
    compactor['deps'].compact = async () => { totals = { ...totals, input: totals.input + 200_000 }; context = { ...context, compaction: { id: 'msg_c2', seq: 12, status: 'completed' } }; return { id: 'msg_c2' }; };
    await compactor.afterTurn(h.paseo.api, agent(), 'completed');
    expect(journal().at(-1)).toMatchObject({ trigger: 'compaction', estCost: expect.closeTo(0.4) });
  });
});

describe('when it does not', () => {
  test('a team that is not always-on, or whose definition opted out', async () => {
    expect(await compactor.afterTurn(h.paseo.api, agent(), 'completed')).toBe('skipped');
    alwaysOn({ compact: false });
    expect(await compactor.afterTurn(h.paseo.api, agent(), 'completed')).toBe('skipped');
    expect(compacts).toEqual([]);
  });

  test('a team that has ended, an agent on no team, another provider', async () => {
    alwaysOn();
    h.store.update('guess', team => { team.endedAt = '2026-12-02T00:00:00Z'; });
    expect(await compactor.afterTurn(h.paseo.api, agent(), 'completed')).toBe('skipped');
    h.store.update('guess', team => { delete team.endedAt; });
    expect(await compactor.afterTurn(h.paseo.api, hookAgent({ id: 'a-stranger', metadata: {} }), 'completed')).toBe('skipped');
    expect(await compactor.afterTurn(h.paseo.api, agent('coder', 'claude-team'), 'completed')).toBe('skipped');
    expect(compacts).toEqual([]);
  });

  test('a turn that failed or was canceled', async () => {
    alwaysOn();
    expect(await compactor.afterTurn(h.paseo.api, agent(), 'failed')).toBe('skipped');
    expect(await compactor.afterTurn(h.paseo.api, agent(), 'canceled')).toBe('skipped');
    expect(compacts).toEqual([]);
  });

  test('a context under the threshold, or one that cannot be read', async () => {
    alwaysOn();
    context = { promptTokens: 59_999 };
    expect(await compactor.afterTurn(h.paseo.api, agent(), 'completed')).toBe('skipped');
    context = {};
    expect(await compactor.afterTurn(h.paseo.api, agent(), 'completed')).toBe('skipped');
    expect(compacts).toEqual([]);
  });

  test('while a task is in progress for the member (submitted or working), but not once it is done or waits on the sender', async () => {
    alwaysOn();
    const id = h.service.store.create('guess', { from: 'orchestrator', to: 'coder', message: 'do it' }).id;
    expect(await compactor.afterTurn(h.paseo.api, agent(), 'completed')).toBe('skipped');
    h.service.store.update('guess', id, { by: 'coder', state: toTaskState('working' as never), message: 'on it' });
    expect(await compactor.afterTurn(h.paseo.api, agent(), 'completed')).toBe('skipped');
    expect(compacts).toEqual([]);
    h.service.store.update('guess', id, { by: 'coder', state: toTaskState('completed' as never), message: 'ok' });
    expect(await compactor.afterTurn(h.paseo.api, agent(), 'completed')).toBe('compacted');
  });

  test('while another member has a task in progress (the whole team has to be idle, not only the member that ended the turn)', async () => {
    alwaysOn();
    const id = h.service.store.create('guess', { from: 'orchestrator', to: 'other', message: 'do it' }).id;
    expect(await compactor.afterTurn(h.paseo.api, agent(), 'completed')).toBe('skipped');
    h.service.store.update('guess', id, { by: 'other', state: toTaskState('working' as never), message: 'on it' });
    expect(await compactor.afterTurn(h.paseo.api, agent(), 'completed')).toBe('skipped');
    expect(compacts).toEqual([]);
    h.service.store.update('guess', id, { by: 'other', state: toTaskState('completed' as never), message: 'ok' });
    expect(await compactor.afterTurn(h.paseo.api, agent(), 'completed')).toBe('compacted');
  });

  test('while another member\'s agent is running a turn or waits for a permission, though it has no task', async () => {
    alwaysOn();
    const other = h.paseo.agents.get('a-other')!;
    other.status = 'running';
    expect(await compactor.afterTurn(h.paseo.api, agent(), 'completed')).toBe('skipped');
    other.status = 'idle';
    other.pendingPermissions = [{ id: 'p1' }];
    expect(await compactor.afterTurn(h.paseo.api, agent(), 'completed')).toBe('skipped');
    expect(compacts).toEqual([]);
    other.pendingPermissions = [];
    expect(await compactor.afterTurn(h.paseo.api, agent(), 'completed')).toBe('compacted');
  });

  test('while the team is paused', async () => {
    alwaysOn({ pausedAt: '2026-12-02T00:00:00Z' });
    expect(await compactor.afterTurn(h.paseo.api, agent(), 'completed')).toBe('skipped');
    expect(compacts).toEqual([]);
  });

  test('a task that arrives while the session is being read (after the first look) stops it before anything is sent', async () => {
    alwaysOn();
    compactor['deps'].context = async () => { h.service.store.create('guess', { from: 'orchestrator', to: 'other', message: 'new work' }); return context; };
    expect(await compactor.afterTurn(h.paseo.api, agent(), 'completed')).toBe('skipped');
    expect(compacts).toEqual([]);
  });

  test('a task or a pause that arrives in the last moment before the request goes out (the guard, read synchronously) sends nothing', async () => {
    alwaysOn();
    beforeRequest = () => { h.service.store.create('guess', { from: 'orchestrator', to: 'other', message: 'new work' }); };
    expect(await compactor.afterTurn(h.paseo.api, agent(), 'completed')).toBe('skipped');
    expect(compacts).toEqual([]);
    expect(journal()).toEqual([]);
    beforeRequest = () => { h.store.update('guess', team => { team.alwaysOn = { ...team.alwaysOn!, pausedAt: '2026-12-02T00:00:00Z' }; }); };
    h.service.store.list('guess').forEach(task => h.service.store.update('guess', task.id, { by: 'other', state: toTaskState('completed' as never), message: 'ok' }));
    expect(await compactor.afterTurn(h.paseo.api, agent(), 'completed')).toBe('skipped');
    expect(compacts).toEqual([]);
  });

  test('a compaction already running, or one newer than the last model call (the context is small already)', async () => {
    alwaysOn();
    context = { promptTokens: 80_000, assistantSeq: 10, compaction: { id: 'msg_x', seq: 12, status: 'running' } };
    expect(await compactor.afterTurn(h.paseo.api, agent(), 'completed')).toBe('skipped');
    context = { promptTokens: 80_000, assistantSeq: 10, compaction: { id: 'msg_x', seq: 12, status: 'completed' } };
    expect(await compactor.afterTurn(h.paseo.api, agent(), 'completed')).toBe('skipped');
    context = { promptTokens: 80_000, assistantSeq: 20, compaction: { id: 'msg_x', seq: 12, status: 'completed' } };
    expect(await compactor.afterTurn(h.paseo.api, agent(), 'completed')).toBe('compacted');
  });

  test('a second turn end while the first compaction is still being watched asks for nothing more', async () => {
    alwaysOn();
    build({ finishes: false });
    const first = compactor.afterTurn(h.paseo.api, agent(), 'completed');
    expect(await compactor.afterTurn(h.paseo.api, agent(), 'completed')).toBe('skipped');
    await first;
    expect(compacts).toHaveLength(1);
  });
});

describe('when opencode does not cooperate', () => {
  test('a request that fails is logged and nothing is recorded', async () => {
    alwaysOn();
    compactError = new Error('opencode answered 500 to the compact request');
    expect(await compactor.afterTurn(h.paseo.api, agent(), 'completed')).toBe('failed');
    expect(logs.join('\n')).toContain('500');
    expect(journal()).toEqual([]);
  });

  test('a compaction that never finishes is given up on after the wait, and what it may have cost is recorded as a timeout', async () => {
    alwaysOn();
    build({ finishes: false });
    expect(await compactor.afterTurn(h.paseo.api, agent(), 'completed')).toBe('failed');
    expect(logs.join('\n')).toContain('did not finish in time');
    expect(journal()).toHaveLength(1);
    expect(journal()[0]).toMatchObject({ trigger: 'compaction', compaction: 'timeout' });
  });

  test('a failed compaction is recorded too: the model may have been called, and the budget must see it', async () => {
    alwaysOn();
    build({ finishes: false });
    compactor['deps'].context = async () => ({ ...context, compaction: context.compaction && { ...context.compaction, status: 'failed' } });
    expect(await compactor.afterTurn(h.paseo.api, agent(), 'completed')).toBe('failed');
    expect(journal()).toHaveLength(1);
    expect(journal()[0]).toMatchObject({ trigger: 'compaction', compaction: 'failed' });
  });

  test('while a turn of the member is in flight its compaction is not recorded on its own: the tokens stay with that turn, once', async () => {
    alwaysOn();
    await metrics.turnStarted(h.paseo.api, agent());
    await metrics.compactionEnded(h.paseo.api, agent(), { id: 'msg_z' });
    expect(logs.length + journal().filter(l => l.trigger === 'compaction').length).toBe(0);
  });
});

describe('the turn hook', () => {
  test('starts the compaction after the turn is recorded and does not hold the hook for it', async () => {
    alwaysOn();
    const order: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    await onTurnEnd({
      tasks: { turnAfter: async () => { order.push('tasks'); } } as never,
      metrics: { turnEnded: async () => { order.push('metrics'); } },
      retirer: { onTurnEnd: async () => { order.push('retire'); } },
      compactor: { afterTurn: async () => { order.push('compact'); await gate; return 'compacted' as const; } },
      safely: async (_name, run) => { await run(); },
    }, h.paseo.api, agent(), 'completed', 't1');
    expect(order).toEqual(['tasks', 'metrics', 'retire', 'compact']);
    release();
  });

  test('a compactor that throws does not break the hook', async () => {
    const safely = vi.fn(async (_name: string, run: () => Promise<unknown>) => { await run(); });
    await expect(onTurnEnd({
      tasks: { turnAfter: async () => {} } as never, metrics: { turnEnded: async () => {} }, retirer: { onTurnEnd: async () => {} },
      compactor: { afterTurn: async () => 'skipped' as const }, safely,
    }, h.paseo.api, agent(), 'completed', 't1')).resolves.toBeUndefined();
  });
});
