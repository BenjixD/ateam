// T-1750: an orchestrator that lost its paseo_* tools to a failed Paseo tool bridge is reopened by the plugin with a growing wait, told once
// per outage, and never in a loop; a leftover agent of an ended team on a session a live team holds is archived.
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import type { PaseoApi } from '@getpaseo/client';
import type { ToolsRecord } from '../../server/autostart/watchdog';
import { bridgeVerdict, daemonLogFile, lastBridgeFailure, watchedBridgeFailure } from '../../server/team/bridgeLog';
import { BRIDGE_BACKOFF_MS, BridgeWatch } from '../../server/team/bridgeWatch';
import { harness, type Harness } from '../helpers/tasks';

const T0 = Date.parse('2026-12-31T05:00:00Z');
const FAILED = T0 + 32 * 60_000;
const ORCH = 'a-orchestrator';

let h: Harness;
let clock: number;
let failedAt: number | undefined;
let record: ToolsRecord | undefined;
let told: Array<{ team: string; title: string; text?: string }>;
let logs: string[];

const api = () => h.paseo.api as PaseoApi;
const handed = (at: number): ToolsRecord => ({ agentId: ORCH, at: new Date(at).toISOString(), tools: ['task_send', 'tell_user'] });
const watch = (extra: Partial<ConstructorParameters<typeof BridgeWatch>[0]> = {}) => new BridgeWatch({
  store: h.store, failedAt: () => failedAt, readTools: () => record, now: () => clock, log: m => logs.push(m),
  teller: { tell: async entry => { told.push(entry as never); return undefined as never; } },
  ...extra,
});

beforeEach(() => {
  h = harness(['coder-1']);
  clock = FAILED + 10_000;
  failedAt = FAILED;
  record = handed(T0);
  told = [];
  logs = [];
  h.paseo.addAgent(ORCH).status = 'idle';
});
afterEach(() => h.cleanup());

describe('bridgeLog', () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'agent-teams-bridgelog-')); });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));
  const line = (o: Record<string, unknown>) => JSON.stringify({ level: 40, hostname: 'h', daemonVersion: '0.21.5', module: 'provider-snapshot-manager', ...o });
  const BRIDGE = 'Cannot connect the Paseo tool bridge to OpenCode. Install the plugin from /x and configure a reachable bridge URL: Transport\ncaused by: OpenCode /api/rpc/paseo.bridge/bind failed (HTTP 400)';

  test('the newest "Cannot connect the Paseo tool bridge" line of the daemon log counts; a stall, an unrelated failure and a line that is not JSON do not', () => {
    const file = join(dir, 'daemon.log');
    writeFileSync(file, [
      line({ time: 1000, msg: 'OpenCode event stream interrupted; reconciling on reconnect', error: 'OpenCode event stream stalled' }),
      line({ time: 2000, msg: 'OpenCode reconnect reconciliation failed', error: BRIDGE }),
      'not json with tool bridge in it',
      line({ time: 3000, msg: 'Could not unbind the OpenCode Paseo bridge', error: 'Transport' }),
      line({ time: 1500, msg: 'agent handleStreamEvent: turn_failed', error: BRIDGE }),
      line({ time: 4000, msg: 'Background provider refresh failed', error: 'Cannot reach OpenCode v2 server: Cannot connect the Paseo tool bridge' }),
    ].join('\n'));
    expect(lastBridgeFailure(file)).toBe(2000);
  });

  test('no file, or no failure in it: undefined', () => {
    expect(lastBridgeFailure(join(dir, 'missing.log'))).toBeUndefined();
    const file = join(dir, 'daemon.log');
    writeFileSync(file, line({ time: 1, msg: 'ws_runtime_metrics' }) + '\n');
    expect(lastBridgeFailure(file)).toBeUndefined();
  });

  test('only the end of a big log is read', () => {
    const file = join(dir, 'daemon.log');
    writeFileSync(file, line({ time: 5, msg: 'OpenCode reconnect reconciliation failed', error: BRIDGE }) + '\n' + 'x'.repeat(4_100_000) + '\n');
    expect(lastBridgeFailure(file)).toBeUndefined();
  });

  test('the watched reader reads only what was appended, counts whole lines only, and keeps the newest failure it saw', () => {
    const file = join(dir, 'daemon.log');
    const failure = (time: number) => line({ time, msg: 'OpenCode reconnect reconciliation failed', error: BRIDGE });
    writeFileSync(file, failure(7) + '\n');
    const read = watchedBridgeFailure(file);
    expect(read()).toBe(7);
    appendFileSync(file, line({ time: 8, msg: 'ws_runtime_metrics' }) + '\n');
    expect(read()).toBe(7);
    const next = failure(9);
    appendFileSync(file, next.slice(0, 40));
    expect(read()).toBe(7);
    appendFileSync(file, next.slice(40) + '\n');
    expect(read()).toBe(9);
    // a rotated log (shorter): read from its end again; what was seen is not forgotten
    writeFileSync(file, line({ time: 10, msg: 'ws_runtime_metrics' }) + '\n');
    expect(read()).toBe(9);
    rmSync(file);
    expect(read()).toBe(9);
  });

  test('$PASEO_HOME decides where the log is', () => {
    expect(daemonLogFile({ PASEO_HOME: '/p' }, '/home/u')).toBe('/p/daemon.log');
    expect(daemonLogFile({}, '/home/u')).toBe('/home/u/.paseo/daemon.log');
  });

  test('the verdict: tools handed out after the last failure are bound, before it stale, none without a record for that agent', () => {
    expect(bridgeVerdict(handed(T0), ORCH, undefined)).toMatchObject({ state: 'bound' });
    expect(bridgeVerdict(handed(T0), ORCH, T0 - 1)).toMatchObject({ state: 'bound' });
    expect(bridgeVerdict(handed(T0), ORCH, T0 + 1)).toMatchObject({ state: 'stale', failedAt: T0 + 1 });
    expect(bridgeVerdict(handed(T0), 'other', T0 + 1)).toEqual({ state: 'none' });
    expect(bridgeVerdict(undefined, ORCH, T0 + 1)).toEqual({ state: 'none' });
    expect(bridgeVerdict({ ...handed(T0), tools: ['x'] }, ORCH, T0 + 1)).toEqual({ state: 'none' });
  });
});

describe('BridgeWatch.scan', () => {
  test('tools handed out after the last failure (or no failure at all): nothing is done and no client is needed', async () => {
    const w = watch();
    failedAt = T0 - 1;
    expect(w.needsLook()).toBe(false);
    expect(await w.scan(api())).toEqual([]);
    failedAt = undefined;
    expect(await w.scan(api())).toEqual([]);
    expect(h.paseo.calls.reload).toEqual([]);
  });

  test('a failure newer than the tools record: the first try waits a minute for Paseo\'s own reconnect, then reopens the orchestrator', async () => {
    const w = watch();
    expect(w.needsLook()).toBe(true);
    clock = FAILED + 30_000;
    expect(await w.scan(api())).toEqual([]);
    expect(h.paseo.calls.reload).toEqual([]);
    clock = FAILED + BRIDGE_BACKOFF_MS[0]!;
    expect(await w.scan(api())).toEqual(['Guess: reopened try 1']);
    expect(h.paseo.calls.reload).toEqual([ORCH]);
    expect(logs.join('\n')).toMatch(/lost its paseo_\* tools/);
    expect(told).toEqual([]);
  });

  test('the wait grows: 1, 2, 5 and 15 minutes, and a look in between does nothing', async () => {
    const w = watch();
    let at = FAILED + BRIDGE_BACKOFF_MS[0]!;
    const tries: number[] = [];
    for (const gap of BRIDGE_BACKOFF_MS.slice(1)) {
      clock = at;
      await w.scan(api());
      tries.push(h.paseo.calls.reload.length);
      clock = at + gap - 1;
      await w.scan(api());
      expect(h.paseo.calls.reload.length).toBe(tries.at(-1));
      at += gap;
    }
    expect(tries).toEqual([1, 2, 3]);
  });

  test('a reopen that works (the open hook hands the tools again) ends the outage with one notice, and nothing more', async () => {
    const w = watch();
    clock = FAILED + BRIDGE_BACKOFF_MS[0]!;
    await w.scan(api());
    record = handed(clock + 2_000);
    clock += 30_000;
    expect(await w.scan(api())).toEqual(['Guess: restored after 1']);
    expect(told).toHaveLength(1);
    expect(told[0]).toMatchObject({ team: 'guess', title: 'Guess: the orchestrator\'s tools are back' });
    expect(told[0]!.text).toContain('1 try');
    expect(w.outageOf('guess')).toBeUndefined();
    clock += 60 * 60_000;
    expect(await w.scan(api())).toEqual([]);
    expect(told).toHaveLength(1);
    expect(h.paseo.calls.reload).toHaveLength(1);
  });

  test('a reopen that fails is tried again later; after the last try it tells once how to fix it, and then does not try again', async () => {
    const w = watch();
    h.paseo.agents.get(ORCH)!.reloadError = new Error('Cannot connect the Paseo tool bridge to OpenCode (HTTP 400)');
    for (let i = 0; i < 40; i++) {
      clock += 5 * 60_000;
      await w.scan(api());
    }
    expect(h.paseo.calls.reload).toHaveLength(BRIDGE_BACKOFF_MS.length);
    expect(told).toHaveLength(1);
    expect(told[0]).toMatchObject({ title: 'Guess: the orchestrator has no team tools' });
    expect(told[0]!.text).toMatch(/4 reopens did not bring them back.*HTTP 400.*ateam team attach guess/);
    expect(w.outageOf('guess')?.gaveUp).toBe(true);
  });

  test('a new failure after giving up starts a new outage with its own tries and notice', async () => {
    const w = watch();
    h.paseo.agents.get(ORCH)!.reloadError = new Error('nope');
    for (let i = 0; i < 40; i++) { clock += 5 * 60_000; await w.scan(api()); }
    expect(told).toHaveLength(1);
    failedAt = clock + 1_000;
    clock = failedAt + BRIDGE_BACKOFF_MS[0]!;
    await w.scan(api());
    expect(h.paseo.calls.reload).toHaveLength(BRIDGE_BACKOFF_MS.length + 1);
  });

  test('an orchestrator that is running a turn is never reopened; it is looked at again soon and the wait is no try', async () => {
    const w = watch();
    h.paseo.agents.get(ORCH)!.status = 'running';
    clock = FAILED + BRIDGE_BACKOFF_MS[0]!;
    await w.scan(api());
    expect(h.paseo.calls.reload).toEqual([]);
    expect(w.outageOf('guess')?.attempts).toBe(0);
    h.paseo.agents.get(ORCH)!.status = 'idle';
    clock += 30_000;
    await w.scan(api());
    expect(h.paseo.calls.reload).toEqual([ORCH]);
  });

  test('a failure that scrolled out of the log is still the outage\'s: the tools are not taken for back, and no notice is told', async () => {
    const w = watch();
    clock = FAILED + BRIDGE_BACKOFF_MS[0]!;
    await w.scan(api());
    failedAt = undefined;
    clock += BRIDGE_BACKOFF_MS[1]!;
    await w.scan(api());
    expect(h.paseo.calls.reload).toHaveLength(2);
    expect(told).toEqual([]);
  });

  test('an archived orchestrator is not reopened and the outage is dropped', async () => {
    const w = watch();
    h.paseo.agents.get(ORCH)!.archivedAt = '2026-12-31T06:00:00Z';
    clock = FAILED + BRIDGE_BACKOFF_MS[0]!;
    await w.scan(api());
    expect(h.paseo.calls.reload).toEqual([]);
    expect(w.outageOf('guess')).toBeUndefined();
  });

  test('a team that has ended, and a team whose record names no tools for this agent, are left alone', async () => {
    const w = watch();
    record = undefined;
    clock = FAILED + BRIDGE_BACKOFF_MS[0]!;
    await w.scan(api());
    record = handed(T0);
    h.store.update('guess', team => { team.endedAt = '2026-12-31T06:00:00Z'; });
    await w.scan(api());
    expect(h.paseo.calls.reload).toEqual([]);
  });

  test('a failure of the Paseo call for one team is logged and does not stop the pass', async () => {
    const w = watch();
    clock = FAILED + BRIDGE_BACKOFF_MS[0]!;
    const broken = api();
    (broken as any).agents = { ref: () => { throw new Error('daemon gone'); } };
    expect(await w.scan(broken)).toEqual([]);
    expect(logs.join('\n')).toContain('daemon gone');
  });
});

describe('BridgeWatch.sweepSuperseded', () => {
  const ended = (agentId: string, sessionId: string) => h.store.save({
    id: 'old', name: 'Old', workspaceId: 'w', directory: '/r', serverId: 'srv_1', createdAt: 'then', endedAt: '2026-12-29T22:36:56Z',
    members: [], orchestrator: { sessionId, agentId, serverId: 'srv_1', adoptedAt: 'then', boundarySeq: 1 },
  } as never);
  const live = (sessionId: string) => h.store.update('guess', team => { (team as any).orchestrator = { sessionId, agentId: ORCH, serverId: 'srv_1', adoptedAt: 'now', boundarySeq: 1 }; });

  test('the agent an ended team left on the session a live team holds is archived, once', async () => {
    live('ses_same');
    ended('a-old', 'ses_same');
    h.paseo.addAgent('a-old').status = 'idle';
    failedAt = undefined;
    const w = watch();
    expect(w.needsLook()).toBe(true);
    expect(await w.sweepSuperseded(api())).toEqual(['a-old']);
    expect(h.paseo.calls.archive).toEqual(['a-old']);
    expect(await w.sweepSuperseded(api())).toEqual([]);
    expect(h.paseo.calls.archive).toEqual(['a-old']);
    expect(w.needsLook()).toBe(false);
  });

  test('a different session, a running agent and an agent that is the live team\'s own are not archived', async () => {
    live('ses_same');
    ended('a-old', 'ses_other');
    const w = watch();
    expect(await w.sweepSuperseded(api())).toEqual([]);
    ended('a-old', 'ses_same');
    h.paseo.addAgent('a-old').status = 'running';
    expect(await w.sweepSuperseded(api())).toEqual([]);
    ended(ORCH, 'ses_same');
    expect(await w.sweepSuperseded(api())).toEqual([]);
    expect(h.paseo.calls.archive).toEqual([]);
  });

  test('an archive that fails is logged once and not retried in a loop', async () => {
    live('ses_same');
    ended('a-old', 'ses_same');
    h.paseo.addAgent('a-old');
    h.paseo.archiveError = new Error('busy');
    const w = watch();
    expect(await w.sweepSuperseded(api())).toEqual([]);
    expect(await w.sweepSuperseded(api())).toEqual([]);
    expect(logs.filter(l => l.includes('could not archive a-old'))).toHaveLength(1);
  });
});
