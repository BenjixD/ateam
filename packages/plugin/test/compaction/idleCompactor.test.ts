// Compaction at idle: an always-on team's member that ends a turn with a large context is compacted while the cache is warm.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { IdleCompactor, MIN_GROWTH, NoteLedger, triggerOf, NotIdleError, type SessionContext } from '../../server/compaction';
import { countedUsd, Metrics, spendOf, type Tokens } from '../../server/metrics';
import { toTaskState } from '../../server/protocol';
import { Identity } from '../../server/team/identity';
import { onTurnEnd } from '../../server/team/turnEnd';
import { hookAgent } from '../helpers/fakes';
import { harness, member, type Harness } from '../helpers/tasks';

let h: Harness;
let clock: number;
let totals: Tokens & { model?: string };
/** What each compaction message used, by id (opencode keeps it on the message; the session's totals include it). */
let used: Record<string, Tokens>;
let context: SessionContext;
let compacts: string[];
let compactError: Error | undefined;
let metrics: Metrics;
let compactor: IdleCompactor;
let logs: string[];
/** Each note is put under a key of its own. */
const KEY = expect.stringMatching(/^team-resume-[0-9a-f]{12}$/);
let beforeRequest: (() => void) | undefined;
/** Runs when opencode has the request, after the guard's last look (what happens in the seconds the compaction takes). */
let afterRequest: (() => void) | undefined;
let aborts: Array<[string, string]>;
let abortFails: number;

const agent = (label = 'coder', provider = 'opencode-team/anthropic/x') => hookAgent({ id: `a-${label}`, provider, metadata: { team: { id: 'Guess', label } } });
const tokens = (input: number, output = 0, cost = 0, cacheRead = 0): Tokens => ({ input, output, reasoning: 0, cacheRead, cacheWrite: 0, cost });
const alwaysOn = (extra: Record<string, unknown> = {}) => h.store.update('guess', team => { team.alwaysOn = { dailyBudget: 5, since: '2026-12-01T00:00:00Z', budgetCounts: 'all', ...extra } as never; });
const usageOf = async (_session: string, ids: string[]) => Object.fromEntries(ids.map(id => [id, used[id] ?? tokens(0)]));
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
      if (guard && !(await guard())) throw new NotIdleError();
      if (compactError) throw compactError;
      compacts.push(session);
      context = { ...context, compaction: { id: 'msg_c1', seq: (context.assistantSeq ?? 0) + 2, status: 'running' } };
      if (options.finishes !== false) {
        used.msg_c1 = tokens(700, 200, 0.25);
        totals = { ...totals, input: totals.input + 700, output: totals.output + 200, cost: totals.cost + 0.25 };
        context = { ...context, compaction: { ...context.compaction!, status: 'completed' } };
      }
      afterRequest?.();
      return { id: 'msg_c1' };
    },
    abort: async (session, id) => {
      aborts.push([session, id]);
      if (abortFails-- > 0) throw new Error('opencode answered 500 to the cancel request');
      return 'cancelled';
    },
    requested: (a, id, pending) => metrics.compactionRequested(a.id, id, { ...pending, provider: a.provider }),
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
  afterRequest = undefined;
  aborts = [];
  abortFails = 0;
  compacts = [];
  compactError = undefined;
  totals = tokens(1000, 100, 1);
  used = {};
  context = { promptTokens: 80_000, assistantSeq: 10 };
  h = harness(['coder', 'other'], [member('coder'), member('other')]);
  h.paseo.addAgent('a-coder', { sessionId: 'ses_a', provider: 'opencode-team' });
  h.paseo.addAgent('a-other', { sessionId: 'ses_b', provider: 'opencode-team' });
  metrics = new Metrics({ store: h.store, tasks: h.service, identity: new Identity({ store: h.store }), tokens: async () => totals, compactionUsage: usageOf, now: () => clock });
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
    compactor['deps'].compact = async () => { used.msg_c2 = tokens(200_000); totals = { ...totals, input: totals.input + 200_000 }; context = { ...context, compaction: { id: 'msg_c2', seq: 12, status: 'completed' } }; return { id: 'msg_c2' }; };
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

  test('a session is compacted again only once the prompt is MIN_GROWTH above what its last compaction left (the pilot orchestrator: 49798 after, trigger 60000)', async () => {
    alwaysOn();
    context = { promptTokens: 60_000, assistantSeq: 10, lastAfter: 49_798 };
    expect(await compactor.afterTurn(h.paseo.api, agent(), 'completed')).toBe('skipped');
    context = { promptTokens: 48_461 + MIN_GROWTH - 1, assistantSeq: 10, lastAfter: 48_461 };
    expect(await compactor.afterTurn(h.paseo.api, agent(), 'completed')).toBe('skipped');
    expect(compacts).toEqual([]);
    context = { promptTokens: 48_461 + MIN_GROWTH, assistantSeq: 10, lastAfter: 48_461 };
    expect(await compactor.afterTurn(h.paseo.api, agent(), 'completed')).toBe('compacted');
    expect(compacts).toHaveLength(1);
  });

  test('a compaction that freed a lot but left a context above the threshold (120k to 83k, 114k to 72k) is not followed by another', async () => {
    alwaysOn();
    context = { promptTokens: 83_000, assistantSeq: 10, lastAfter: 83_000 };
    expect(await compactor.afterTurn(h.paseo.api, agent(), 'completed')).toBe('skipped');
    context = { promptTokens: 74_400, assistantSeq: 10, lastAfter: 72_447 };
    expect(await compactor.afterTurn(h.paseo.api, agent(), 'completed')).toBe('skipped');
    expect(compacts).toEqual([]);
  });

  test('triggerOf: the team threshold when nothing is known, and never lower than it', () => {
    expect(triggerOf(60_000, {})).toBe(60_000);
    expect(triggerOf(60_000, { lastAfter: 20_000 })).toBe(60_000);
    expect(triggerOf(60_000, { lastAfter: 48_461 })).toBe(78_461);
    expect(triggerOf(90_000, { lastAfter: 48_461 })).toBe(90_000);
    expect(triggerOf(60_000, { lastAfter: 83_000 })).toBe(113_000);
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

  test('a member that starts a turn with no task while the server is being found (before the request goes out) stops it', async () => {
    alwaysOn();
    beforeRequest = () => compactor.turnBegan(agent('other'));
    expect(await compactor.afterTurn(h.paseo.api, agent(), 'completed')).toBe('skipped');
    expect(compacts).toEqual([]);
    beforeRequest = undefined;
    expect(await compactor.afterTurn(h.paseo.api, agent(), 'completed')).toBe('skipped');
    await compactor.afterTurn(h.paseo.api, agent('other'), 'failed');
    expect(await compactor.afterTurn(h.paseo.api, agent(), 'completed')).toBe('compacted');
  });

  test('a member on another host that starts a turn after the last status read (the guard asks again, and the watcher\'s turn start is counted) sends nothing', async () => {
    alwaysOn();
    h.store.update('guess', team => { team.members.find(m => m.label === 'other')!.serverId = 'srv_2'; });
    let status = 'idle';
    const remote = { agents: { ref: () => ({ refresh: async () => {}, get status() { return status; }, pendingPermissions: [] }) } };
    compactor['deps'].apiOf = async (paseo, serverId) => (serverId === 'srv_2' ? (remote as never) : paseo);
    // The status turns to running only once the request is about to go out: after the first look, so only the guard's own look can see it.
    beforeRequest = () => { status = 'running'; };
    expect(await compactor.afterTurn(h.paseo.api, agent(), 'completed')).toBe('skipped');
    expect(compacts).toEqual([]);
    // Or it is the stream that says so, before the host has the status (a turn start the watcher reports, no task).
    status = 'idle';
    beforeRequest = () => compactor.turnBegan({ id: 'a-other', metadata: { team: { id: 'Guess', label: 'other' } } } as never);
    expect(await compactor.afterTurn(h.paseo.api, agent(), 'completed')).toBe('skipped');
    expect(compacts).toEqual([]);
    beforeRequest = undefined;
    compactor.turnEnded({ id: 'a-other' });
    expect(await compactor.afterTurn(h.paseo.api, agent(), 'completed')).toBe('compacted');
  });

  test('a member on another host that starts a turn after the last look (a status the daemon has not yet seen, a watcher event that is late) has the compaction taken back, not left to overlap it', async () => {
    alwaysOn();
    h.store.update('guess', team => { team.members.find(m => m.label === 'other')!.serverId = 'srv_2'; });
    let status = 'idle';
    const remote = { agents: { ref: () => ({ refresh: async () => {}, get status() { return status; }, pendingPermissions: [] }) } };
    compactor['deps'].apiOf = async (paseo, serverId) => (serverId === 'srv_2' ? (remote as never) : paseo);
    build({ finishes: false });
    compactor['deps'].apiOf = async (paseo, serverId) => (serverId === 'srv_2' ? (remote as never) : paseo);
    // The guard saw it idle; the remote turn starts as the request goes out, and only a later status read says so.
    afterRequest = () => { status = 'running'; };
    expect(await compactor.afterTurn(h.paseo.api, agent(), 'completed')).toBe('failed');
    expect(compacts).toEqual(['ses_a']);
    expect(aborts).toEqual([['ses_a', 'msg_c1']]);
    expect(logs.join('\n')).toContain('was taken back (other is not idle (running))');
    // What the compaction cost until then is recorded, and it is no turn of the member's.
    expect(journal().filter(l => l.trigger === 'compaction')).toHaveLength(1);
    expect(journal()[0]).toMatchObject({ trigger: 'compaction', compaction: 'failed' });
  });

  test('a turn start only the watcher reports (the daemon\'s status still says idle) takes the compaction back too; an abort that fails is asked again at the next look', async () => {
    alwaysOn();
    build({ finishes: false });
    abortFails = 1;
    afterRequest = () => compactor.turnBegan({ id: 'a-other', metadata: { team: { id: 'Guess', label: 'other' } } } as never);
    expect(await compactor.afterTurn(h.paseo.api, agent(), 'completed')).toBe('failed');
    expect(aborts).toHaveLength(2);
    expect(logs.join('\n')).toContain('could not take back the compaction');
    expect(logs.join('\n')).toContain('was taken back (other is in a turn)');
  });

  test('the turn start the compaction itself makes on the session (the daemon reports it as a turn of the member) is not work: the compaction is not taken back', async () => {
    alwaysOn();
    build({ finishes: false });
    afterRequest = () => compactor.turnBegan(agent());
    expect(await compactor.afterTurn(h.paseo.api, agent(), 'completed')).toBe('failed');
    expect(aborts).toEqual([]);
    expect(logs.join('\n')).toContain('did not finish in time');
    expect(logs.join('\n')).not.toContain('was taken back');
  });

  test('the turn start taken as the compaction\'s own is work when a user message came with it: a real turn that began first takes the compaction back', async () => {
    alwaysOn();
    context = { ...context, userSeq: 5 };
    build({ finishes: false });
    afterRequest = () => { compactor.turnBegan(agent()); context = { ...context, userSeq: 6 }; };
    expect(await compactor.afterTurn(h.paseo.api, agent(), 'completed')).toBe('failed');
    expect(aborts).toEqual([['ses_a', 'msg_c1']]);
    expect(logs.join('\\n')).toContain('was taken back (a turn began on the session)');
  });

  test('the compaction\'s own turn start comes with no user message: it is not taken back', async () => {
    alwaysOn();
    context = { ...context, userSeq: 5 };
    build({ finishes: false });
    afterRequest = () => compactor.turnBegan(agent());
    expect(await compactor.afterTurn(h.paseo.api, agent(), 'completed')).toBe('failed');
    expect(aborts).toEqual([]);
    expect(logs.join('\\n')).not.toContain('was taken back');
  });

  test('a second turn start of the member while its compaction runs is work: the compaction is taken back', async () => {
    alwaysOn();
    build({ finishes: false });
    afterRequest = () => { compactor.turnBegan(agent()); compactor.turnBegan(agent()); };
    expect(await compactor.afterTurn(h.paseo.api, agent(), 'completed')).toBe('failed');
    expect(aborts).toEqual([['ses_a', 'msg_c1']]);
    expect(logs.join('\n')).toContain('was taken back (a turn began on the team)');
  });

  test('a compaction that did not go out leaves no mark: the next turn start of the member is counted', async () => {
    alwaysOn();
    beforeRequest = () => { h.service.store.create('guess', { from: 'orchestrator', to: 'other', message: 'new work' }); };
    expect(await compactor.afterTurn(h.paseo.api, agent(), 'completed')).toBe('skipped');
    expect(compactor['own'].size).toBe(0);
    compactor.turnBegan(agent());
    expect([...compactor['began'].values()]).toEqual([1]);
  });

  test('a compaction that runs long on a team that stays idle is waited for, not taken back', async () => {
    alwaysOn();
    build({ finishes: false });
    expect(await compactor.afterTurn(h.paseo.api, agent(), 'completed')).toBe('failed');
    expect(logs.join('\n')).toContain('did not finish in time');
    expect(aborts).toEqual([]);
    expect(journal().filter(l => l.compaction === 'timeout')).toHaveLength(1);
  });

  test('the member that ended the turn starting its next one while the session is read stops it too', async () => {
    alwaysOn();
    compactor['deps'].context = async () => { compactor.turnBegan(agent()); return context; };
    expect(await compactor.afterTurn(h.paseo.api, agent(), 'completed')).toBe('skipped');
    expect(compacts).toEqual([]);
  });

  test('a turn the plugin saw begin and not end counts as busy though Paseo has not yet said running; a turn nobody ended for 30 minutes does not', async () => {
    alwaysOn();
    compactor.turnBegan(agent('other'));
    expect(await compactor.afterTurn(h.paseo.api, agent(), 'completed')).toBe('skipped');
    clock += 31 * 60_000;
    expect(await compactor.afterTurn(h.paseo.api, agent(), 'completed')).toBe('compacted');
  });

  test('an adopted orchestrator, which is not on the roster, that is running (or waits for a permission) stops it', async () => {
    h.store.update('guess', team => {
      team.members = team.members.filter(m => m.label !== 'orchestrator');
      team.orchestrator = { sessionId: 'ses_o', agentId: 'a-adopted', serverId: 'srv_1', adoptedAt: 'now' } as never;
    });
    alwaysOn();
    const orchestrator = h.paseo.addAgent('a-adopted', { sessionId: 'ses_o', provider: 'opencode' });
    orchestrator.status = 'running';
    expect(await compactor.afterTurn(h.paseo.api, agent(), 'completed')).toBe('skipped');
    orchestrator.status = 'idle';
    orchestrator.pendingPermissions = [{ id: 'p' }];
    expect(await compactor.afterTurn(h.paseo.api, agent(), 'completed')).toBe('skipped');
    orchestrator.pendingPermissions = [];
    expect(await compactor.afterTurn(h.paseo.api, agent(), 'completed')).toBe('compacted');
  });

  test('a member whose status is unknown, or cannot be read, is busy; only one Paseo no longer has is gone', async () => {
    alwaysOn();
    const other = h.paseo.agents.get('a-other')!;
    other.status = undefined as never;
    expect(await compactor.afterTurn(h.paseo.api, agent(), 'completed')).toBe('skipped');
    other.status = 'initializing';
    expect(await compactor.afterTurn(h.paseo.api, agent(), 'completed')).toBe('skipped');
    other.status = 'idle';
    const real = h.paseo.api.agents.ref.bind(h.paseo.api.agents);
    h.paseo.api.agents.ref = ((id: string) => { if (id === 'a-other') throw new Error('connection reset'); return real(id); }) as never;
    expect(await compactor.afterTurn(h.paseo.api, agent(), 'completed')).toBe('skipped');
    h.paseo.api.agents.ref = ((id: string) => { if (id === 'a-other') throw new Error('agent not found'); return real(id); }) as never;
    expect(await compactor.afterTurn(h.paseo.api, agent(), 'completed')).toBe('compacted');
    h.paseo.api.agents.ref = real as never;
    context = { promptTokens: 80_000, assistantSeq: 40 };
    other.status = 'closed';
    expect(await compactor.afterTurn(h.paseo.api, agent(), 'completed')).toBe('compacted');
  });

  test('a member on another host is asked on that host, and busy there stops it', async () => {
    alwaysOn();
    h.store.update('guess', team => { team.members.find(m => m.label === 'other')!.serverId = 'srv_2'; });
    const asked: string[] = [];
    const remote = { agents: { ref: () => ({ refresh: async () => {}, status: 'running', pendingPermissions: [] }) } };
    compactor['deps'].apiOf = async (paseo, serverId) => { asked.push(serverId); return serverId === 'srv_2' ? (remote as never) : paseo; };
    expect(await compactor.afterTurn(h.paseo.api, agent(), 'completed')).toBe('skipped');
    expect(asked).toContain('srv_2');
    remote.agents.ref = () => ({ refresh: async () => {}, status: 'idle', pendingPermissions: [] });
    expect(await compactor.afterTurn(h.paseo.api, agent(), 'completed')).toBe('compacted');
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

  test('late charges are taken in without waiting for a turn of that session: settleLate adds them once, as a line of their own, and only for compactions that did not end complete', async () => {
    alwaysOn();
    await turn('t1');
    build({ finishes: false });
    expect(await compactor.afterTurn(h.paseo.api, agent(), 'completed')).toBe('failed');
    await metrics.settleLate('guess');
    expect(journal().filter(l => l.topUp)).toEqual([]);
    // The member is idle and stays so; the compaction's model call goes on.
    used.msg_c1 = tokens(700, 200, 0.25);
    await metrics.settleLate('guess');
    await metrics.settleLate('guess');
    const late = journal().filter(l => l.trigger === 'compaction' && l.topUp);
    expect(late).toHaveLength(1);
    expect(late[0]).toMatchObject({ compaction: 'timeout', label: 'coder', agent: 'a-coder', tokens: { input: 700, output: 200, cost: expect.closeTo(0.25) } });
    expect(spendOf(journal().map(l => JSON.stringify(l)).join('\n')).compactionUsd).toBeCloseTo(0.25);
    used.msg_c1 = tokens(900, 250, 0.4);
    await metrics.settleLate('guess');
    expect(journal().filter(l => l.topUp)).toHaveLength(2);
    expect(spendOf(journal().map(l => JSON.stringify(l)).join('\n')).compactionUsd).toBeCloseTo(0.4);
    // The next turn read adds nothing the sweep already added.
    await turn('t2');
    expect(journal().filter(l => l.topUp)).toHaveLength(2);
  });

  test('late charges of a model whose provider reports no price are priced as the compaction itself was (its model), not as the member\'s charter is, and the next read does not price them again', async () => {
    alwaysOn();
    await turn('t1');
    const sol = 'openrouter/openai/gpt-6.2-sol';
    build({ finishes: false });
    const compactStub = compactor['deps'].compact;
    compactor['deps'].compact = async (session, guard) => { const out = await compactStub(session, guard); context = { ...context, compaction: { ...context.compaction!, model: sol } }; return out; };
    expect(await compactor.afterTurn(h.paseo.api, agent(), 'completed')).toBe('failed');
    expect(journal().find(l => l.trigger === 'compaction')).toMatchObject({ compaction: 'timeout', model: sol });
    used.msg_c1 = tokens(200_000, 0, 0);
    await metrics.settleLate('guess');
    const late = journal().filter(l => l.topUp);
    expect(late).toHaveLength(1);
    expect(late[0]).toMatchObject({ model: sol, tokens: { input: 200_000 }, estCost: expect.closeTo(0.4) });
    // A turn read of the same session afterwards adds nothing and prices nothing differently.
    await turn('t2');
    expect(journal().filter(l => l.topUp)).toHaveLength(1);
    expect(spendOf(journal().map(l => JSON.stringify(l)).join('\n')).compactionUsd).toBeCloseTo(0.4);
  });

  test('a compaction whose model was known only while it ran (it never ended) is recorded with that model', async () => {
    alwaysOn();
    await turn('t1');
    const sol = 'openrouter/openai/gpt-6.2-sol';
    build({ finishes: false });
    const compactStub = compactor['deps'].compact;
    compactor['deps'].compact = async (session, guard) => { const out = await compactStub(session, guard); context = { ...context, compaction: { ...context.compaction!, model: sol } }; return out; };
    await compactor.afterTurn(h.paseo.api, agent(), 'completed');
    expect(journal().find(l => l.trigger === 'compaction')).toMatchObject({ model: sol });
  });

  test('an agent that loses its runtime session after the request is still charged: the compaction is read by the session it was asked of, and its late charges too', async () => {
    alwaysOn();
    await turn('t1');
    build({ finishes: false });
    const sessions: string[] = [];
    metrics['deps'].compactionUsage = async (session, ids) => { sessions.push(session); return usageOf(session, ids); };
    used.msg_c1 = tokens(700, 200, 0.25);
    afterRequest = () => { h.paseo.addAgent('a-coder', { sessionId: null, provider: 'opencode-team' }); };
    expect(await compactor.afterTurn(h.paseo.api, agent(), 'completed')).toBe('failed');
    expect(journal().find(l => l.trigger === 'compaction')).toMatchObject({ session: 'ses_a', compaction: 'timeout', tokens: { input: 700, output: 200, cost: expect.closeTo(0.25) } });
    expect(sessions).toEqual(['ses_a']);
    used.msg_c1 = tokens(900, 250, 0.4);
    await metrics.settleLate('guess');
    expect(journal().filter(l => l.topUp)).toHaveLength(1);
    expect(spendOf(journal().map(l => JSON.stringify(l)).join('\n')).compactionUsd).toBeCloseTo(0.4);
  });

  test('a member replaced after the request is still charged, under the label the request was made for, and the late charges too', async () => {
    alwaysOn();
    await turn('t1');
    build({ finishes: false });
    const recorded: unknown[] = [];
    const record = compactor['deps'].record;
    compactor['deps'].record = async (paseo, a, compaction) => { recorded.push(compaction); await record(paseo, a, compaction); };
    used.msg_c1 = tokens(700, 200, 0.25);
    afterRequest = () => { h.store.update('guess', team => { team.members.find(m => m.label === 'coder')!.agentId = 'a-coder-new'; }); };
    expect(await compactor.afterTurn(h.paseo.api, agent(), 'completed')).toBe('failed');
    expect(recorded).toEqual([expect.objectContaining({ id: 'msg_c1', team: { id: 'guess', label: 'coder' } })]);
    expect(journal().find(l => l.trigger === 'compaction')).toMatchObject({ label: 'coder', agent: 'a-coder', compaction: 'timeout', tokens: { cost: expect.closeTo(0.25) } });
    used.msg_c1 = tokens(900, 250, 0.4);
    await metrics.settleLate('guess');
    expect(journal().filter(l => l.topUp)).toEqual([expect.objectContaining({ label: 'coder', agent: 'a-coder' })]);
    expect(spendOf(journal().map(l => JSON.stringify(l)).join('\n')).compactionUsd).toBeCloseTo(0.4);
  });

  test('a plugin that stops after the request was accepted and before its end was written still charges the compaction, once, when it starts again', async () => {
    alwaysOn();
    await turn('t1');
    const file = join(h.store.folder('guess'), 'metrics.jsonl');
    let asAtStop = '';
    build({ finishes: false });
    const sleep = compactor['deps'].sleep!;
    compactor['deps'].sleep = async ms => { asAtStop ||= readFileSync(file, 'utf8'); await sleep(ms); };
    used.msg_c1 = tokens(700, 200, 0.25);
    await compactor.afterTurn(h.paseo.api, agent(), 'completed');
    expect(asAtStop).toContain('"k":"pending"');
    expect(asAtStop).not.toContain('"trigger":"compaction"');
    // The process stopped there: the journal is what it was then.
    writeFileSync(file, asAtStop);
    const again = new Metrics({ store: h.store, tasks: h.service, identity: new Identity({ store: h.store }), tokens: async () => totals, compactionUsage: usageOf, now: () => clock });
    await again.settleLate('guess');
    await again.settleLate('guess');
    const lines = journal().filter(l => l.trigger === 'compaction');
    expect(lines).toEqual([expect.objectContaining({ topUp: true, label: 'coder', agent: 'a-coder', session: 'ses_a', tokens: expect.objectContaining({ cost: expect.closeTo(0.25) }) })]);
    const later = new Metrics({ store: h.store, tasks: h.service, identity: new Identity({ store: h.store }), tokens: async () => totals, compactionUsage: usageOf, now: () => clock });
    await later.settleLate('guess');
    expect(journal().filter(l => l.trigger === 'compaction')).toHaveLength(1);
    expect(spendOf(readFileSync(file, 'utf8')).compactionUsd).toBeCloseTo(0.25);
  });

  test('a startup settlement by a new run while the old run\'s compaction is still being waited on, then the old run\'s own end: charged once, not twice', async () => {
    alwaysOn();
    await turn('t1');
    build({ finishes: false });
    used.msg_c1 = tokens(700, 200, 0.25);
    const sleep = compactor['deps'].sleep!;
    let settled = false;
    compactor['deps'].sleep = async ms => {
      if (!settled) {
        settled = true;
        const fresh = new Metrics({ store: h.store, tasks: h.service, identity: new Identity({ store: h.store }), tokens: async () => totals, compactionUsage: usageOf, now: () => clock });
        await fresh.settleLate('guess');
      }
      await sleep(ms);
    };
    await compactor.afterTurn(h.paseo.api, agent(), 'completed');
    const lines = journal().filter(l => l.trigger === 'compaction');
    expect(lines.length).toBeGreaterThanOrEqual(2);
    expect(lines.find(l => l.topUp)).toMatchObject({ tokens: expect.objectContaining({ cost: expect.closeTo(0.25) }) });
    const text = readFileSync(join(h.store.folder('guess'), 'metrics.jsonl'), 'utf8');
    expect(spendOf(text).compactionUsd).toBeCloseTo(0.25);
    expect(spendOf(text).compactions).toBe(1);
    await metrics.settleLate('guess');
    expect(spendOf(readFileSync(join(h.store.folder('guess'), 'metrics.jsonl'), 'utf8')).compactionUsd).toBeCloseTo(0.25);
  });

  test('a request this process is still waiting on is not settled early as if it had been lost, and is recorded once as usual', async () => {
    alwaysOn();
    await turn('t1');
    build({ finishes: false });
    used.msg_c1 = tokens(700, 200, 0.25);
    afterRequest = () => { void metrics.settleLate('guess'); };
    await compactor.afterTurn(h.paseo.api, agent(), 'completed');
    await metrics.settleLate('guess');
    const lines = journal().filter(l => l.trigger === 'compaction');
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ key: 'a-coder:compaction:msg_c1', compaction: 'timeout' });
    expect(spendOf(readFileSync(join(h.store.folder('guess'), 'metrics.jsonl'), 'utf8')).compactionUsd).toBeCloseTo(0.25);
  });

  test('a compaction whose model first appears after the timeout is priced on the model its own message names, even over the charter\'s', async () => {
    alwaysOn();
    await turn('t1');
    const sol = 'openrouter/openai/gpt-6.2-sol';
    build({ finishes: false });
    expect(await compactor.afterTurn(h.paseo.api, agent(), 'completed')).toBe('failed');
    expect(journal().find(l => l.trigger === 'compaction')?.model).toBeUndefined();
    used.msg_c1 = { ...tokens(200_000, 0, 0), model: sol } as never;
    await metrics.settleLate('guess');
    const late = journal().filter(l => l.topUp);
    expect(late).toHaveLength(1);
    expect(late[0]).toMatchObject({ model: sol, estCost: expect.closeTo(0.4) });
    expect(late[0].tokens).not.toHaveProperty('model');
    await metrics.settleLate('guess');
    expect(journal().filter(l => l.topUp)).toHaveLength(1);
    expect(spendOf(journal().map(l => JSON.stringify(l)).join('\n')).compactionUsd).toBeCloseTo(0.4);
  });

  test('a compaction that ended complete is never read again by settleLate', async () => {
    alwaysOn();
    await turn('t1');
    build({ finishes: true });
    expect(await compactor.afterTurn(h.paseo.api, agent(), 'completed')).toBe('compacted');
    used.msg_c1 = tokens(5000, 500, 3);
    await metrics.settleLate('guess');
    expect(journal().filter(l => l.topUp)).toEqual([]);
  });

  test('a compaction that timed out more than a day ago is let go by settleLate', async () => {
    alwaysOn();
    await turn('t1');
    build({ finishes: false });
    expect(await compactor.afterTurn(h.paseo.api, agent(), 'completed')).toBe('failed');
    clock += 25 * 3_600_000;
    used.msg_c1 = tokens(5000, 500, 3);
    await metrics.settleLate('guess');
    expect(journal().filter(l => l.topUp)).toEqual([]);
  });

  test('charges that arrive after a timeout are added when the next turn is measured: a line of their own, once, counted in the budget and the compaction figure', async () => {
    alwaysOn();
    await turn('t1');
    build({ finishes: false });
    expect(await compactor.afterTurn(h.paseo.api, agent(), 'completed')).toBe('failed');
    expect(journal().filter(l => l.trigger === 'compaction')).toHaveLength(1);
    // The model call carries on after the wait: the compaction message grows, and so does the session's total.
    used.msg_c1 = tokens(700, 200, 0.25);
    totals = { ...totals, input: totals.input + 700, output: totals.output + 200, cost: totals.cost + 0.25 };
    await turn('t2', () => { totals = { ...totals, input: totals.input + 40, cost: totals.cost + 0.04 }; });
    await turn('t3');
    const lines = journal();
    expect(lines.find(l => l.key === 'a-coder:t2').tokens).toMatchObject({ input: 40, cost: expect.closeTo(0.04) });
    const late = lines.filter(l => l.trigger === 'compaction' && l.topUp);
    expect(late).toHaveLength(1);
    expect(late[0]).toMatchObject({ compaction: 'timeout', tokens: { input: 700, output: 200, cost: expect.closeTo(0.25) } });
    const figures = spendOf(lines.map(l => JSON.stringify(l)).join('\n'));
    expect(figures.compactionUsd).toBeCloseTo(0.25);
    expect(figures.compactions).toBe(1);
    expect(figures.compactionsFailed).toBe(1);
    expect(countedUsd(figures, 'autonomous')).toBeGreaterThanOrEqual(0.25);
    // A later charge is added once more, and the same one is never added twice (not after a restart either).
    used.msg_c1 = tokens(900, 200, 0.35);
    totals = { ...totals, input: totals.input + 200, cost: totals.cost + 0.1 };
    const again = new Metrics({ store: h.store, tasks: h.service, identity: new Identity({ store: h.store }), tokens: async () => totals, compactionUsage: usageOf, now: () => clock });
    for (const m of [again, again]) { await m.turnStarted(h.paseo.api, agent()); clock += 1; await m.turnEnded(h.paseo.api, agent(), `t-${clock}`); }
    const all = spendOf(journal().map(l => JSON.stringify(l)).join('\n'));
    expect(all.compactionUsd).toBeCloseTo(0.35);
    expect(all.compactions).toBe(1);
  });

  test('a compaction that completed with its usage read is never topped up', async () => {
    alwaysOn();
    await turn('t1');
    await compactor.afterTurn(h.paseo.api, agent(), 'completed');
    used.msg_c1 = tokens(900, 200, 0.35);
    await turn('t2');
    expect(journal().filter(l => l.topUp)).toEqual([]);
  });

  test('a failed compaction is recorded too: the model may have been called, and the budget must see it', async () => {
    alwaysOn();
    build({ finishes: false });
    compactor['deps'].context = async () => ({ ...context, compaction: context.compaction && { ...context.compaction, status: 'failed' } });
    expect(await compactor.afterTurn(h.paseo.api, agent(), 'completed')).toBe('failed');
    expect(journal()).toHaveLength(1);
    expect(journal()[0]).toMatchObject({ trigger: 'compaction', compaction: 'failed' });
  });

  test('a turn in flight while the compaction is recorded: the compaction keeps its own usage, the turn is not charged for it, and the turn\'s own tokens stay', async () => {
    alwaysOn();
    await metrics.turnStarted(h.paseo.api, agent());
    totals = { ...totals, input: totals.input + 300, cost: totals.cost + 0.1 };
    used.msg_z = tokens(700, 200, 0.25);
    totals = { ...totals, input: totals.input + 700, output: totals.output + 200, cost: totals.cost + 0.25 };
    metrics.compactionRequested('a-coder', 'msg_z');
    await metrics.compactionEnded(h.paseo.api, agent(), { id: 'msg_z' });
    totals = { ...totals, input: totals.input + 50, cost: totals.cost + 0.05 };
    await metrics.turnEnded(h.paseo.api, agent(), 't-flight');
    const lines = journal();
    expect(lines.find(l => l.trigger === 'compaction').tokens).toMatchObject({ input: 700, output: 200, cost: expect.closeTo(0.25) });
    expect(lines.find(l => l.key === 'a-coder:t-flight').tokens).toMatchObject({ input: 350, output: 0, cost: expect.closeTo(0.15) });
  });

  test('the next turn finishing before the compaction is recorded does not absorb it: the compaction subtotal is its cost, not $0 (the usage is split by id)', async () => {
    alwaysOn();
    await turn('t1');
    expect(await compactor['deps'].compact('ses_a')).toEqual({ id: 'msg_c1' });
    metrics.compactionRequested('a-coder', 'msg_c1');
    await turn('t2', () => { totals = { ...totals, input: totals.input + 40, cost: totals.cost + 0.04 }; });
    await metrics.compactionEnded(h.paseo.api, agent(), { id: 'msg_c1', status: 'completed' });
    const lines = journal();
    expect(lines.find(l => l.key === 'a-coder:t2').tokens).toMatchObject({ input: 40, cost: expect.closeTo(0.04) });
    const figures = spendOf(lines.map(l => JSON.stringify(l)).join('\n'));
    expect(figures.compactionUsd).toBeCloseTo(0.25);
    expect(figures.compactions).toBe(1);
    expect(figures.autonomousUsd).toBeGreaterThanOrEqual(0.25);
  });

  test('a compaction asked for by an earlier run of the plugin stays split by id after a restart (the journal knows its id)', async () => {
    alwaysOn();
    await turn('t1');
    await compactor.afterTurn(h.paseo.api, agent(), 'completed');
    const again = new Metrics({ store: h.store, tasks: h.service, identity: new Identity({ store: h.store }), tokens: async () => totals, compactionUsage: usageOf, now: () => clock });
    await again.turnStarted(h.paseo.api, agent());
    totals = { ...totals, input: totals.input + 10 };
    await again.turnEnded(h.paseo.api, agent(), 't2');
    expect(journal().find(l => l.key === 'a-coder:t2').tokens).toMatchObject({ input: 10, cost: 0 });
  });

  test('when the compaction\'s usage cannot be read, the turn is a gap (not a guess)', async () => {
    alwaysOn();
    await turn('t1');
    await compactor.afterTurn(h.paseo.api, agent(), 'completed');
    metrics['deps'].compactionUsage = async () => undefined;
    await turn('t2', () => { totals = { ...totals, input: totals.input + 10 }; });
    expect(journal().find(l => l.key === 'a-coder:t2')).toMatchObject({ gap: 'unread' });
  });
});

describe('the resume note', () => {
  let stored: Array<{ session: string; key: string; value: string; at: number }>;
  const wire = (put?: (session: string, key: string, value: string) => Promise<void>, note: (teamId: string, label: string) => string | undefined = (teamId, label) => `note for ${label} of ${teamId}`) => {
    stored = [];
    compactor['deps'].note = note;
    compactor['deps'].putInstruction = put ?? (async (session, key, value) => { stored.push({ session, key, value, at: compacts.length }); });
  };

  test('is stored in the session\'s instructions, under its key, before the compaction is asked for, and for the member whose session it is', async () => {
    alwaysOn();
    wire();
    expect(await compactor.afterTurn(h.paseo.api, agent(), 'completed')).toBe('compacted');
    expect(stored).toEqual([{ session: 'ses_a', key: 'team-resume', value: 'note for coder of guess', at: 0 }]);
    expect(compacts).toEqual(['ses_a']);
  });

  test('a note that cannot be stored is logged and the compaction goes on; so is a note that cannot be built', async () => {
    alwaysOn();
    wire(async () => { throw new Error('opencode answered 500 to the instruction entry'); });
    expect(await compactor.afterTurn(h.paseo.api, agent(), 'completed')).toBe('compacted');
    expect(logs.join('\n')).toContain('the resume note was not stored (opencode answered 500');
    context = { promptTokens: 80_000, assistantSeq: 40 };
    wire(undefined, () => { throw new Error('boom'); });
    expect(await compactor.afterTurn(h.paseo.api, agent(), 'completed')).toBe('compacted');
    expect(logs.join('\n')).toContain('(boom)');
    expect(compacts).toHaveLength(2);
  });

  test('is not stored when nothing is compacted: a team that is not idle, a context under the threshold, a turn that failed', async () => {
    alwaysOn();
    wire();
    h.service.store.create('guess', { from: 'orchestrator', to: 'other', message: 'work' });
    expect(await compactor.afterTurn(h.paseo.api, agent(), 'completed')).toBe('skipped');
    h.service.store.list('guess').forEach(task => h.service.store.update('guess', task.id, { by: 'other', state: toTaskState('completed' as never), message: 'ok' }));
    context = { promptTokens: 1000, assistantSeq: 10 };
    expect(await compactor.afterTurn(h.paseo.api, agent(), 'completed')).toBe('skipped');
    context = { promptTokens: 80_000, assistantSeq: 10 };
    expect(await compactor.afterTurn(h.paseo.api, agent(), 'failed')).toBe('skipped');
    expect(stored).toEqual([]);
  });

  describe('and taken out again', () => {
    let removed: Array<[string, string]>;
    let failRemove: boolean;
    const ledgerOf = () => new NoteLedger({ folder: id => h.store.folder(id), remove: async (session, key) => { if (failRemove) throw new Error('opencode is down'); removed.push([session, key]); }, log: m => logs.push(m) });
    beforeEach(() => { removed = []; failRemove = false; });
    const wired = () => { wire(); compactor['deps'].ledger = ledgerOf(); };

    test('when the session\'s next turn ends: it has read the note', async () => {
      alwaysOn();
      wired();
      expect(await compactor.afterTurn(h.paseo.api, agent(), 'completed')).toBe('compacted');
      expect(compactor['deps'].ledger!.has('guess', 'a-coder')).toBe(true);
      expect(removed).toEqual([]);
      context = { promptTokens: 1000, assistantSeq: 60 };
      expect(await compactor.afterTurn(h.paseo.api, agent(), 'completed')).toBe('skipped');
      expect(removed).toEqual([['ses_a', KEY]]);
      expect(compactor['deps'].ledger!.has('guess', 'a-coder')).toBe(false);
    });

    test('also after a turn that failed; and a note that could not be taken out is tried again at the next turn', async () => {
      alwaysOn();
      wired();
      await compactor.afterTurn(h.paseo.api, agent(), 'completed');
      failRemove = true;
      await compactor.afterTurn(h.paseo.api, agent(), 'failed');
      expect(removed).toEqual([]);
      expect(compactor['deps'].ledger!.has('guess', 'a-coder')).toBe(true);
      failRemove = false;
      await compactor.afterTurn(h.paseo.api, agent(), 'failed');
      expect(removed).toEqual([['ses_a', KEY]]);
    });

    test('a queued compaction that is confirmed cancelled leaves no note behind; one whose end is not known keeps it for the next turn end', async () => {
      alwaysOn();
      build({ finishes: false });
      wired();
      afterRequest = () => compactor.turnBegan({ id: 'a-other', metadata: { team: { id: 'Guess', label: 'other' } } } as never);
      expect(await compactor.afterTurn(h.paseo.api, agent(), 'completed')).toBe('failed');
      expect(aborts).toEqual([['ses_a', 'msg_c1']]);
      expect(removed).toEqual([['ses_a', KEY]]);
      expect(compactor['deps'].ledger!.has('guess', 'a-coder')).toBe(false);
      // The abort could not say what became of it (not queued, not running): the note may already have been read by the compaction, so it stays.
      removed = [];
      aborts = [];
      compactor.turnEnded({ id: 'a-other' });
      context = { promptTokens: 80_000, assistantSeq: 20 };
      compactor['deps'].abort = async (session, id) => { aborts.push([session, id]); return 'gone'; };
      compactor['deps'].ledger = ledgerOf();
      expect(await compactor.afterTurn(h.paseo.api, agent(), 'completed')).toBe('failed');
      expect(aborts).toHaveLength(1);
      expect(removed).toEqual([]);
      expect(compactor['deps'].ledger!.has('guess', 'a-coder')).toBe(true);
    });

    test('a cancellation whose note removal fails is tried again by the sweep, whoever the agent is', async () => {
      alwaysOn();
      build({ finishes: false });
      wired();
      afterRequest = () => compactor.turnBegan({ id: 'a-other', metadata: { team: { id: 'Guess', label: 'other' } } } as never);
      failRemove = true;
      await compactor.afterTurn(h.paseo.api, agent(), 'completed');
      expect(removed).toEqual([]);
      failRemove = false;
      await compactor['deps'].ledger!.sweep([{ id: 'guess', members: [{ agentId: 'a-coder' }, { agentId: 'a-other' }] }]);
      expect(removed).toEqual([['ses_a', KEY]]);
    });

    test('when the last look finds work and no request goes out: the note put a moment before is taken out at once', async () => {
      alwaysOn();
      wired();
      beforeRequest = () => { h.service.store.create('guess', { from: 'orchestrator', to: 'other', message: 'new work' }); };
      expect(await compactor.afterTurn(h.paseo.api, agent(), 'completed')).toBe('skipped');
      expect(compacts).toEqual([]);
      expect(stored).toHaveLength(1);
      expect(removed).toEqual([['ses_a', KEY]]);
      expect(compactor['deps'].ledger!.has('guess', 'a-coder')).toBe(false);
    });

    test('when the request itself fails; and when the note could not be put (nothing is left half written)', async () => {
      alwaysOn();
      wired();
      compactError = new Error('opencode answered 500 to the compact request');
      expect(await compactor.afterTurn(h.paseo.api, agent(), 'completed')).toBe('failed');
      expect(removed).toEqual([['ses_a', KEY]]);
      compactError = undefined;
      removed = [];
      compactor['deps'].putInstruction = async () => { throw new Error('opencode answered 500 to the instruction entry'); };
      expect(await compactor.afterTurn(h.paseo.api, agent(), 'completed')).toBe('compacted');
      expect(removed).toEqual([['ses_a', KEY]]);
      expect(compactor['deps'].ledger!.has('guess', 'a-coder')).toBe(false);
    });

    test('a team that ends while the note is still being put: the removal waits for the put, so no note is left in the session', async () => {
      alwaysOn();
      wired();
      const inSession = new Set<string>();
      let release!: () => void;
      let began!: () => void;
      const gate = new Promise<void>(resolve => { release = resolve; });
      const putBegan = new Promise<void>(resolve => { began = resolve; });
      compactor['deps'].putInstruction = async (session, key) => { began(); await gate; inSession.add(`${session}/${key}`); };
      const ledger = new NoteLedger({ folder: id => h.store.folder(id), remove: async (session, key) => { inSession.delete(`${session}/${key}`); removed.push([session, key]); }, log: m => logs.push(m) });
      compactor['deps'].ledger = ledger;
      const turn = compactor.afterTurn(h.paseo.api, agent(), 'completed');
      await putBegan;
      const ending = ledger.clearTeam('guess');
      await new Promise(resolve => setTimeout(resolve, 20));
      expect(removed).toEqual([]);
      release();
      await ending;
      await turn;
      expect([...inSession]).toEqual([]);
      expect(removed).toEqual([['ses_a', KEY]]);
      expect(ledger.has('guess', 'a-coder')).toBe(false);
    });

    test('a ledger that cannot be written: no note is put (it could never be taken out), and the compaction goes on', async () => {
      alwaysOn();
      wire();
      compactor['deps'].ledger = Object.assign(ledgerOf(), { record: () => undefined });
      expect(await compactor.afterTurn(h.paseo.api, agent(), 'completed')).toBe('compacted');
      expect(stored).toEqual([]);
      expect(logs.join('\n')).toContain('the resume note was not stored (the ledger of notes could not be written)');
    });

    test('a removal that failed for a member that is gone since is tried again at the next turn end of its team', async () => {
      alwaysOn();
      wired();
      const ledger = compactor['deps'].ledger!;
      ledger.record('guess', 'a-gone', 'tester', 'ses_gone');
      failRemove = true;
      await compactor.afterTurn(h.paseo.api, agent(), 'failed');
      expect(ledger.has('guess', 'a-gone')).toBe(true);
      failRemove = false;
      await compactor.afterTurn(h.paseo.api, agent(), 'failed');
      expect(removed).toEqual([['ses_gone', KEY]]);
      expect(ledger.has('guess', 'a-gone')).toBe(false);
    });

    test('a note is recorded before it is put, so one that hangs is still found', async () => {
      alwaysOn();
      wired();
      let during = false;
      compactor['deps'].putInstruction = async () => { during = compactor['deps'].ledger!.has('guess', 'a-coder'); };
      await compactor.afterTurn(h.paseo.api, agent(), 'completed');
      expect(during).toBe(true);
    });
  });

  test('without a note builder nothing is stored and the compaction is as before', async () => {
    alwaysOn();
    stored = [];
    compactor['deps'].putInstruction = async (session, key, value) => { stored.push({ session, key, value, at: 0 }); };
    expect(await compactor.afterTurn(h.paseo.api, agent(), 'completed')).toBe('compacted');
    expect(stored).toEqual([]);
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

describe('compactions that keep failing are told, and stopped for a while (G7 not-working list)', () => {
  let told: Array<{ kind: string; title: string; text?: string }>;
  beforeEach(() => {
    told = [];
    compactor['deps'].teller = { tell: async input => { told.push(input); return { written: true } as never; } };
    alwaysOn();
  });

  test('two failures tell nothing; the third tells once (with how to look), and the agent is left alone for half an hour: no model call meanwhile', async () => {
    compactError = new Error('opencode answered 500 to the compact request');
    for (let i = 0; i < 2; i++) expect(await compactor.afterTurn(h.paseo.api, agent(), 'completed')).toBe('failed');
    expect(told).toEqual([]);
    expect(await compactor.afterTurn(h.paseo.api, agent(), 'completed')).toBe('failed');
    expect(told).toHaveLength(1);
    expect(told[0]).toMatchObject({ kind: 'notice', title: 'coder: compaction failed 3 times in a row' });
    expect(told[0]!.text).toContain('30 minutes');
    compactError = undefined;
    expect(await compactor.afterTurn(h.paseo.api, agent(), 'completed')).toBe('skipped');
    expect(compacts).toEqual([]);
    clock += 31 * 60_000;
    expect(await compactor.afterTurn(h.paseo.api, agent(), 'completed')).toBe('compacted');
    expect(compacts).toEqual(['ses_a']);
  });

  test('timeouts count, and a failure after the pause is not told again', async () => {
    build({ finishes: false });
    compactor['deps'].teller = { tell: async input => { told.push(input); return { written: true } as never; } };
    const fresh = () => { context = { promptTokens: 80_000, assistantSeq: 10 }; };
    for (let i = 0; i < 3; i++) { fresh(); await compactor.afterTurn(h.paseo.api, agent(), 'completed'); }
    expect(told.map(t => t.title)).toEqual(['coder: compaction timed out 3 times in a row']);
    clock += 31 * 60_000;
    fresh();
    expect(await compactor.afterTurn(h.paseo.api, agent(), 'completed')).toBe('failed');
    expect(told).toHaveLength(1);
  });

  test('an agent that is cooling still has the resume note its turn has read taken out', async () => {
    compactError = new Error('500');
    for (let i = 0; i < 3; i++) await compactor.afterTurn(h.paseo.api, agent(), 'completed');
    const cleared: string[] = [];
    compactor['deps'].ledger = { clearAgent: async (_team: string, agentId: string) => { cleared.push(agentId); return true; }, clearInactive: async () => false } as never;
    compactError = undefined;
    expect(await compactor.afterTurn(h.paseo.api, agent(), 'completed')).toBe('skipped');
    expect(cleared).toEqual(['a-coder']);
    expect(compacts).toEqual([]);
  });

  test('a success in between clears the count; another agent is not held back by one that fails; a team that is busy is not a failure', async () => {
    compactError = new Error('500');
    await compactor.afterTurn(h.paseo.api, agent(), 'completed');
    await compactor.afterTurn(h.paseo.api, agent(), 'completed');
    compactError = undefined;
    expect(await compactor.afterTurn(h.paseo.api, agent(), 'completed')).toBe('compacted');
    context = { promptTokens: 80_000, assistantSeq: 10 };
    compactError = new Error('500');
    await compactor.afterTurn(h.paseo.api, agent(), 'completed');
    await compactor.afterTurn(h.paseo.api, agent(), 'completed');
    expect(told).toEqual([]);
    await compactor.afterTurn(h.paseo.api, agent(), 'completed');
    expect(told).toHaveLength(1);
    compactError = undefined;
    expect(await compactor.afterTurn(h.paseo.api, agent('other'), 'completed')).toBe('compacted');
  });
});
