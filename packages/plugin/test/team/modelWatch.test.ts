// G7 C3/C4: a model that leaves the catalog is found before a run fails on it, and N members on it produce one notice for the user and one note per team.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import type { PaseoApi } from '@getpaseo/client';
import { Health } from '../../server/team/health';
import { ModelCatalog } from '../../server/team/modelCatalog';
import { ModelWatch, providersOf } from '../../server/team/modelWatch';
import type { WindowManager } from '../../server/team/windows';
import { hookAgent } from '../helpers/fakes';
import { harness, member, type Harness } from '../helpers/tasks';

const DEAD = 'anthropic/claude-sonnet-5-5';
const FALLBACK = 'openrouter/anthropic/claude-sonnet-5.5';
const FAULT = `Model unavailable: ${DEAD}`;

let h: Harness;
let clock: number;
let offered: string[];
let told: Array<{ team: string; title: string; text?: string }>;
let notes: Array<{ team: string; text: string }>;
let lifted: string[];

const api = () => {
  const paseo = h.paseo.api as unknown as { providers: { listModels: unknown } };
  paseo.providers.listModels = async (provider: string) => ({ provider, models: offered.map(id => ({ id, label: id })) });
  return h.paseo.api as PaseoApi;
};
const watch = () => new ModelWatch({
  store: h.store,
  catalog: new ModelCatalog({ now: () => clock }),
  tasks: { notifyOrchestrator: async (_paseo, team, text) => { notes.push({ team: team.id, text }); } },
  teller: { tell: async entry => { told.push(entry as never); return undefined as never; } },
  lift: (teamId, label) => lifted.push(`${teamId}/${label}`),
});

beforeEach(() => {
  clock = 1_000_000;
  offered = [FALLBACK];
  told = [];
  notes = [];
  lifted = [];
  const on = (label: string, extra = {}) => member(label, { model: DEAD, provider: 'opencode', state: 'active', ...extra });
  h = harness(['coder-1', 'coder-2', 'reviewer'], [on('coder-1'), on('coder-2'), on('reviewer', { kind: 'reviewer' }), on('later', { state: 'planned' }), member('safe', { model: FALLBACK, provider: 'opencode', state: 'active' }), on('gone', { state: 'retired' })]);
});
afterEach(() => h.cleanup());

describe('providersOf', () => {
  test('a member runs on what its agent started on, else on what the charter says (planned members count, retired ones with no agent do not)', () => {
    h.store.update('guess', team => { team.members.find(m => m.label === 'coder-1')!.launchedAs = 'opencode-team/openrouter/x/y'; });
    const found = Object.fromEntries(providersOf(h.store.get('guess')!).map(m => [m.label, m.provider]));
    expect(found).toMatchObject({ 'coder-1': 'opencode-team/openrouter/x/y', 'coder-2': `opencode/${DEAD}`, later: `opencode/${DEAD}`, safe: `opencode/${FALLBACK}` });
    expect(found).not.toHaveProperty('gone');
  });
});

describe('ModelWatch.gone (the proof a move without the user\'s yes rests on)', () => {
  test('it names a member\'s model gone only for the model its agent really started on, confirmed by two lists and a list read just now', async () => {
    const w = watch();
    await w.scan(api());
    clock += 70_000;
    await w.scan(api());
    const team = () => h.store.get('guess')!;
    expect(await w.gone(api(), team(), 'coder-1')).toBeUndefined();
    h.store.update('guess', t => { t.members.find(m => m.label === 'coder-1')!.launchedAs = `opencode-team/${DEAD}`; });
    expect(await w.gone(api(), team(), 'coder-1')).toBe(`opencode/${DEAD}`);
    expect(await w.gone(api(), team(), 'later')).toBeUndefined();
    // the model it would move to is judged on the same list as the one that is gone
    offered = [FALLBACK];
    clock += 5_000;
    expect(await w.gone(api(), team(), 'coder-1', `opencode/${FALLBACK}`)).toBe(`opencode/${DEAD}`);
    expect(await w.gone(api(), team(), 'coder-1', 'opencode/openrouter/not/there')).toBeUndefined();
    offered = [];
    clock += 5_000;
    expect(await w.gone(api(), team(), 'coder-1', `opencode/${FALLBACK}`)).toBeUndefined();
    offered = [FALLBACK, DEAD];
    clock += 5_000;
    expect(await w.gone(api(), team(), 'coder-1')).toBeUndefined();
  });
});

describe('ModelWatch.scan', () => {
  test('C3: a model missing from the catalog is announced after the second look 30 s later, not at the first, and before any member fails on it', async () => {
    const w = watch();
    expect(await w.scan(api())).toEqual([]);
    expect(told).toEqual([]);
    clock += 70_000;
    expect(await w.scan(api())).toEqual([`opencode/${DEAD}`]);
    expect(told).toHaveLength(1);
    expect(w.inOutage(`opencode-team/${DEAD}`)).toBe(true);
  });

  test('C4: coder-1, coder-2, the reviewer and the planned member on one dead model are one notice for the user and one note for the orchestrator', async () => {
    const w = watch();
    await w.scan(api());
    clock += 70_000;
    await w.scan(api());
    clock += 600_000;
    await w.scan(api());
    clock += 600_000;
    await w.scan(api());
    expect(told).toHaveLength(1);
    expect(told[0]).toMatchObject({ title: `${DEAD} is no longer offered` });
    for (const label of ['coder-1', 'coder-2', 'reviewer', 'later']) expect(told[0]!.text).toContain(label);
    expect(told[0]!.text).not.toContain('safe');
    expect(notes).toHaveLength(1);
    expect(notes[0]!.text).toContain(`the model ${DEAD} is no longer offered`);
  });

  test('a model that is still offered, or an empty list (the daemon is starting), announces nothing', async () => {
    const w = watch();
    offered = [DEAD, FALLBACK];
    await w.scan(api());
    clock += 70_000;
    await w.scan(api());
    offered = [];
    clock += 70_000;
    await w.scan(api());
    clock += 70_000;
    await w.scan(api());
    expect(told).toEqual([]);
    expect(notes).toEqual([]);
  });

  test('when the model is offered again the outage ends: its members are let go, and a later outage is announced anew', async () => {
    const w = watch();
    await w.scan(api());
    clock += 70_000;
    await w.scan(api());
    offered = [DEAD, FALLBACK];
    clock += 70_000;
    await w.scan(api());
    expect(lifted.sort()).toEqual(['guess/coder-1', 'guess/coder-2', 'guess/later', 'guess/reviewer']);
    expect(w.inOutage(DEAD)).toBe(false);
    offered = [FALLBACK];
    clock += 70_000;
    await w.scan(api());
    clock += 70_000;
    await w.scan(api());
    expect(told).toHaveLength(2);
  });

  test('a team that has ended is not looked at', async () => {
    h.store.update('guess', team => { team.endedAt = 'now'; });
    const w = watch();
    await w.scan(api());
    clock += 70_000;
    expect(await w.scan(api())).toEqual([]);
  });
});

describe('Health reports a member that fails on "Model unavailable" (C4)', () => {
  const windows = { close: async () => {}, open: async () => undefined } as unknown as WindowManager;
  const health = (w: ModelWatch) => new Health({
    store: h.store, tasks: h.service, windows, modelWatch: w, now: () => clock,
    launch: async () => { throw new Error('no launch'); },
    teller: { tell: async entry => { told.push(entry as never); return undefined as never; } },
  });
  const fail = async (hl: Health, label: string, turns = 3) => {
    const agent = hookAgent({ id: `a-${label}`, metadata: { team: { id: 'Guess', label } } });
    for (let i = 0; i < turns; i++) await hl.turnEnded(api(), agent, { kind: 'failed', message: FAULT });
  };

  test('three members failing on one model, three turns each, tell the user once and the orchestrator once', async () => {
    const hl = health(watch());
    for (const label of ['coder-1', 'coder-2', 'reviewer']) await fail(hl, label);
    expect(told).toHaveLength(1);
    expect(told[0]).toMatchObject({ title: `${DEAD} is unavailable` });
    expect(told[0]!.text).toContain('Model unavailable');
    expect(told[0]!.text).not.toContain('gone from its provider');
    expect(told.filter(entry => /cannot run/.test(entry.title))).toEqual([]);
    expect(notes).toHaveLength(1);
    expect(notes[0]!.text).toContain('has not confirmed it gone');
  });

  test('a catalog that has confirmed the model gone makes the same notice a removal; a list that is empty (a start) still groups the failures, worded as failures', async () => {
    const w = watch();
    await w.scan(api());
    clock += 70_000;
    await w.scan(api());
    expect(told).toHaveLength(1);
    const hl = health(w);
    for (const label of ['coder-1', 'coder-2']) await fail(hl, label);
    expect(told).toHaveLength(1);
    expect(notes).toHaveLength(1);

    told = [];
    notes = [];
    offered = [];
    const fresh = health(watch());
    for (const label of ['coder-1', 'coder-2']) await fail(fresh, label);
    expect(told.map(entry => entry.title)).toEqual([`${DEAD} is unavailable`]);
    expect(notes).toHaveLength(1);
  });

  test('C4: members that fail at the same moment, while the catalog is still being read, send one notice, not one each', async () => {
    let release: () => void = () => {};
    const held = new Promise<void>(resolve => { release = resolve; });
    (h.paseo.api as unknown as { providers: { listModels: unknown } }).providers.listModels = async (provider: string) => { await held; return { provider, models: [{ id: FALLBACK, label: FALLBACK }] }; };
    const hl = health(watch());
    const failing = Promise.all(['coder-1', 'coder-2', 'reviewer'].map(label => fail(hl, label, 3)));
    await new Promise(resolve => setTimeout(resolve, 20));
    release();
    await failing;
    expect(told).toHaveLength(1);
    expect(notes).toHaveLength(1);
  });

  test('an outage the catalog never confirmed lapses after an hour (a later failure is told again); a confirmed one does not', async () => {
    offered = [];
    const w = new ModelWatch({ store: h.store, catalog: new ModelCatalog({ now: () => clock }), tasks: { notifyOrchestrator: async (_p, team, text) => { notes.push({ team: team.id, text }); } }, teller: { tell: async entry => { told.push(entry as never); return undefined as never; } }, now: () => clock });
    const hl = health(w);
    await fail(hl, 'coder-1');
    clock += 30 * 60_000;
    await fail(hl, 'coder-2');
    expect(told).toHaveLength(1);
    clock += 31 * 60_000;
    await fail(hl, 'reviewer');
    expect(told).toHaveLength(2);
  });

  test('a member whose model the catalog still offers is told as before, on its own', async () => {
    offered = [DEAD];
    const hl = health(watch());
    await fail(hl, 'coder-1');
    await fail(hl, 'coder-2');
    expect(told.map(entry => entry.title)).toEqual(['coder-1 cannot run: its model is unavailable', 'coder-2 cannot run: its model is unavailable']);
    expect(notes).toEqual([]);
  });

  test('the hold Health put on a member for that model is lifted when the model is back, and the history says so', async () => {
    const w = watch();
    const hl = health(w);
    await fail(hl, 'coder-1');
    expect((hl as any).blocked.get('guess/coder-1')).toMatchObject({ kind: 'unavailable' });
    hl.liftModel('guess', 'coder-1');
    expect((hl as any).blocked.has('guess/coder-1')).toBe(false);
    expect(readFileSync(join(h.store.folder('guess'), 'HISTORY.md'), 'utf8')).toContain('coder-1: its model is offered again; the hold on it is lifted.');
    hl.liftModel('guess', 'coder-2');
  });
});

describe('Health.liftModel does not lift a limit or a refused sign-in', () => {
  test('only an unavailable-model hold is released', async () => {
    const hl = new Health({ store: h.store, tasks: h.service, windows: { close: async () => {}, open: async () => undefined } as unknown as WindowManager, launch: async () => { throw new Error('x'); }, now: () => clock });
    const agent = hookAgent({ id: 'a-coder-1', metadata: { team: { id: 'Guess', label: 'coder-1' } } });
    await hl.turnEnded(api(), agent, { kind: 'failed', message: 'Workspace monthly budget exceeded (402)' });
    hl.liftModel('guess', 'coder-1');
    expect((hl as any).blocked.get('guess/coder-1')).toMatchObject({ kind: 'limit' });
  });
});

describe('ModelWatch.scanDirect: an agent on a direct provider is told once (G7 not-working list)', () => {
  const on = (id: string, provider: string) => h.paseo.addAgent(id, { provider });

  test('the agents of a team that run on anthropic/... directly are one line for the team; an OpenRouter one, a claude agent and an archived one are not', async () => {
    const w = watch();
    on('a-coder-1', 'opencode-team/anthropic/claude-opus-5-5');
    on('a-coder-2', 'opencode-team/anthropic/claude-opus-5-5');
    on('a-reviewer', 'opencode-team/openrouter/anthropic/claude-sonnet-5.5');
    expect(await w.scanDirect(api())).toEqual(['coder-1, coder-2 run on anthropic/claude-opus-5-5, a direct provider.']);
    expect(told).toHaveLength(1);
    expect(told[0]).toMatchObject({ team: 'guess', title: 'Guess: 2 agents on a direct provider' });
    expect(told[0]!.text).toContain('openrouter/');
    expect(await w.scanDirect(api())).toEqual([]);
    expect(told).toHaveLength(1);
  });

  test('a single agent is named; a team that moved to OpenRouter says nothing; an archived agent says nothing', async () => {
    const w = watch();
    on('a-coder-1', 'claude/claude-opus-5-5');
    on('a-coder-2', 'opencode-team/openrouter/x/y');
    on('a-reviewer', 'opencode-team/anthropic/claude-sonnet-5-5').archivedAt = '2026-12-14T10:00:00Z';
    expect(await w.scanDirect(api())).toEqual([]);
    on('a-coder-1', 'opencode-team/anthropic/claude-haiku-5-5').archivedAt = null;
    expect(await w.scanDirect(api())).toEqual(['coder-1 runs on anthropic/claude-haiku-5-5, a direct provider.']);
    expect(told[0]!.title).toBe('Guess: coder-1 on a direct provider');
  });

  test('an adopted orchestrator that has no roster row is looked at too, once, beside the roster\'s agents', async () => {
    const w = watch();
    on('a-orch', 'opencode-team/anthropic/claude-opus-5-5');
    h.store.update('guess', team => { team.orchestrator = { sessionId: 'ses_x', agentId: 'a-orch', serverId: 'srv_1', adoptedAt: 'now', boundarySeq: 1 } as never; });
    expect(await w.scanDirect(api())).toEqual(['orchestrator runs on anthropic/claude-opus-5-5, a direct provider.']);
    expect(await w.scanDirect(api())).toEqual([]);
  });
});
