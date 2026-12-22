import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { attachWith, cliBundle, currentRecord, dropStaleRecord, findProgram, repairAfterLoad, type RepairDeps } from '../../server/reload/repair';
import { repairClaim } from '../../server/reload/claim';
import { readToolsRecord, watchAlwaysOn, writeToolsRecord, type AlwaysOnTeam, type Memory } from '../../server/autostart/watchdog';
import { fakeExec, ok, tmp } from '../autostart/helpers';

const T0 = Date.parse('2026-12-17T21:00:00Z');
let root: string;
let clock: number;
let lines: string[];

const team = (id: string, extra: Partial<AlwaysOnTeam> = {}): AlwaysOnTeam => ({ team: id, agentId: `ag_${id}`, folder: join(root, id), ...extra });
const hasTeamTools = (t: AlwaysOnTeam) => writeToolsRecord(t.folder, t.agentId, ['task_send', 'task_list'], new Date(clock));

/** A daemon after a plugin reload: the agents are up, and `paseo agent reload` + `team attach` is what gives them their tools. */
function daemon(teams: AlwaysOnTeam[], options: { status?: string; attachWorks?: boolean } = {}) {
  const fake = fakeExec((file, args) => {
    const cmd = args.join(' ');
    const inspect = /^agent inspect (\S+) --json$/.exec(cmd);
    if (file === 'paseo' && inspect) return ok(JSON.stringify({ Id: inspect[1], Status: options.status ?? 'idle' }));
    return undefined;
  });
  const attached: string[] = [];
  const deps: RepairDeps = {
    env: {}, exec: fake.exec, paseo: 'paseo', sleep: async ms => { clock += ms; }, now: () => clock, log: l => lines.push(l),
    teams: () => teams,
    attach: async name => {
      attached.push(name);
      fake.calls.push(`team attach ${name}`);
      if (options.attachWorks === false) return { ok: false, detail: 'failed checks: tools' };
      hasTeamTools(teams.find(t => t.team === name)!);
      return { ok: true, detail: 'checks passed' };
    },
    memory: { get: () => undefined, set: () => undefined },
    loadedAt: T0,
  };
  return { deps, calls: fake.calls, attached };
}

beforeEach(() => { root = tmp('reload'); clock = T0; lines = []; });
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe('a plugin reload and the always-on orchestrators (G7, C1, C4)', () => {
  test('a record older than the load is no tools: the orchestrator is reloaded and attached with no model turn, its tools verified, nothing deleted first', async () => {
    const a = team('pr');
    clock = T0 - 3600_000;
    hasTeamTools(a);
    clock = T0;
    const m = daemon([a]);
    const stale = readToolsRecord(a.folder)!;
    let seenAtAttach: string | undefined;
    const attach = m.deps.attach!;
    m.deps.attach = async (name, o) => { seenAtAttach = readToolsRecord(a.folder)?.at; return attach(name, o); };
    const outcome = await repairAfterLoad(m.deps);
    expect(outcome).toMatchObject({ invalidated: [], repaired: ['pr'], failed: [] });
    expect(seenAtAttach).toBe(stale.at);
    expect(m.calls).toEqual(['paseo agent inspect ag_pr --json', 'paseo agent reload ag_pr', 'team attach pr']);
    expect(readToolsRecord(a.folder)!.at).toBe(new Date(T0).toISOString());
    expect(lines.join('\n')).toContain('1 reopened with their tools verified, 0 not');
    expect(existsSync(join(a.folder, 'repair.lock'))).toBe(false);
  });

  test('a record written after the load (a session opened since) is true: no reopen, and the record is left alone', async () => {
    const a = team('pr');
    clock = T0 + 5_000;
    hasTeamTools(a);
    const m = daemon([a]);
    const before = readToolsRecord(a.folder);
    const outcome = await repairAfterLoad(m.deps);
    expect(outcome).toMatchObject({ healthy: ['pr'], repaired: [], failed: [] });
    expect(m.calls).toEqual(['paseo agent inspect ag_pr --json']);
    expect(readToolsRecord(a.folder)).toEqual(before);
  });

  test('an orchestrator that cannot be repaired is reported and its stale record is removed, so the autostart job finds it without tools and retries', async () => {
    const a = team('pr');
    clock = T0 - 1000;
    hasTeamTools(a);
    clock = T0;
    const m = daemon([a], { attachWorks: false });
    const outcome = await repairAfterLoad(m.deps);
    expect(outcome).toMatchObject({ invalidated: ['pr'], repaired: [], failed: ['pr'] });
    expect(readToolsRecord(a.folder)).toBeUndefined();
    expect(lines.join('\n')).toContain('0 reopened with their tools verified, 1 not (the autostart job retries those)');
    expect(existsSync(join(a.folder, 'repair.lock'))).toBe(false);
  });

  test('a failure that leaves a fresh record behind does not remove it', () => {
    const a = team('pr');
    clock = T0 + 1;
    hasTeamTools(a);
    expect(dropStaleRecord(a.folder, T0)).toBe(false);
    expect(readToolsRecord(a.folder)).toBeDefined();
    expect(dropStaleRecord(team('none').folder, T0)).toBe(false);
  });

  test('a paused team is left exactly as it is: record kept, no call about it', async () => {
    const paused = team('slack', { paused: true });
    clock = T0 - 1000;
    hasTeamTools(paused);
    const m = daemon([paused]);
    const outcome = await repairAfterLoad(m.deps);
    expect(outcome.invalidated).toEqual([]);
    expect(m.calls).toEqual([]);
    expect(readToolsRecord(paused.folder)).toBeDefined();
  });

  test('no always-on team: nothing is run', async () => {
    const m = daemon([]);
    expect(await repairAfterLoad(m.deps)).toEqual({ invalidated: [] });
    expect(m.calls).toEqual([]);
  });

  test('when paseo or the CLI cannot be found nothing is touched: the records stay and the autostart job does the repair', async () => {
    const a = team('pr');
    clock = T0 - 1000;
    hasTeamTools(a);
    const m = daemon([a]);
    const outcome = await repairAfterLoad({ ...m.deps, attach: undefined, paseo: undefined, locate: () => undefined, bundle: () => undefined });
    expect(outcome.invalidated).toEqual([]);
    expect(outcome.skipped).toBeDefined();
    expect(readToolsRecord(a.folder)).toBeDefined();
    expect(m.calls).toEqual([]);
  });

  test('a failure inside the pass is logged, never thrown', async () => {
    const a = team('pr');
    const outcome = await repairAfterLoad({ ...daemon([a]).deps, teams: () => { throw new Error('boom'); } });
    expect(outcome.skipped).toBe('boom');
    expect(lines.join('\n')).toContain('failed: boom');
  });

  test('the cooldown memory of the watchdog is used: a team that failed a moment ago is not reopened again by this pass', async () => {
    const a = team('pr');
    clock = T0 - 1000;
    hasTeamTools(a);
    clock = T0;
    const memory: Memory = { get: () => clock - 60_000, set: () => undefined };
    const m = daemon([a]);
    const outcome = await repairAfterLoad({ ...m.deps, memory });
    expect(outcome.failed).toEqual(['pr']);
    expect(m.attached).toEqual([]);
  });
});

describe('two passes at once (the same reload twice, or the autostart job during a repair)', () => {
  const tick = () => new Promise<void>(resolve => setImmediate(resolve));
  const gated = (teams: AlwaysOnTeam[]) => {
    const m = daemon(teams);
    let open!: () => void;
    const gate = new Promise<void>(resolve => { open = resolve; });
    const inner = m.deps.attach!;
    m.deps.attach = async (name, o) => { await gate; return inner(name, o); };
    return { m, open };
  };

  test('a second reload during a repair waits for it and then finds the fresh record: one reopen, not two', async () => {
    const a = team('pr');
    clock = T0 - 1000;
    hasTeamTools(a);
    clock = T0;
    const { m, open } = gated([a]);
    const waiting = { ...m.deps, sleep: async (ms: number) => { clock += ms; await tick(); } };
    const first = repairAfterLoad({ ...waiting, loadedAt: T0 });
    for (let i = 0; i < 5; i++) await tick();
    const second = repairAfterLoad({ ...waiting, loadedAt: T0 });
    for (let i = 0; i < 5; i++) await tick();
    expect(m.attached).toEqual([]);
    open();
    const [one, two] = await Promise.all([first, second]);
    expect(m.attached).toEqual(['pr']);
    expect(one.repaired).toEqual(['pr']);
    expect(two).toMatchObject({ repaired: [], failed: [], healthy: ['pr'] });
    expect(m.calls.filter(c => c.startsWith('paseo agent reload'))).toHaveLength(1);
  });

  test('the autostart job (no waiting) leaves a team whose repair is under way alone: no inspect, no reload, no attach', async () => {
    const a = team('pr');
    clock = T0 - 1000;
    hasTeamTools(a);
    clock = T0;
    const { m, open } = gated([a]);
    const repair = repairAfterLoad({ ...m.deps, loadedAt: T0 });
    for (let i = 0; i < 5; i++) await tick();
    expect(existsSync(join(a.folder, 'repair.lock'))).toBe(true);
    const job = fakeExec();
    const outcome = await watchAlwaysOn({ exec: job.exec, sleep: async () => {}, now: () => clock, log: l => lines.push(l), paseo: 'paseo', attach: async () => { throw new Error('must not attach'); }, claim: repairClaim({ now: () => clock }) }, [a], { force: true });
    expect(job.calls).toEqual([]);
    expect(outcome).toMatchObject({ healthy: [], repaired: [], failed: [] });
    expect(lines.join('\n')).toContain('always-on pr: another pass is repairing it; left to that pass');
    open();
    expect((await repair).repaired).toEqual(['pr']);
  });

  test('the claim is released when the repair throws, and a lock of a dead process is taken over', async () => {
    const a = team('pr');
    clock = T0 - 1000;
    hasTeamTools(a);
    const m = daemon([a]);
    const outcome = await repairAfterLoad({ ...m.deps, attach: async () => { throw new Error('attach blew up'); } });
    expect(outcome.skipped).toBe('attach blew up');
    expect(existsSync(join(a.folder, 'repair.lock'))).toBe(false);
    mkdirSync(a.folder, { recursive: true });
    writeFileSync(join(a.folder, 'repair.lock'), JSON.stringify({ pid: 2 ** 22 + 12345, at: clock }));
    const release = await repairClaim({ now: () => clock })(a);
    expect(release).toBeDefined();
    release!();
  });

  test('currentRecord: a record older than the load reads as none, one at or after it as itself', () => {
    const a = team('pr');
    clock = T0 - 1;
    hasTeamTools(a);
    expect(currentRecord(readToolsRecord, T0)(a.folder)).toBeUndefined();
    clock = T0;
    hasTeamTools(a);
    expect(currentRecord(readToolsRecord, T0)(a.folder)).toBeDefined();
  });
});

describe('the pieces', () => {
  test('findProgram: the explicit AGENT_TEAMS_<NAME>_BIN, then PATH, then the usual places', () => {
    const files = new Set(['/x/paseo', '/opt/homebrew/bin/node', '/home/u/.local/bin/other']);
    const exists = (f: string) => files.has(f);
    expect(findProgram('paseo', { AGENT_TEAMS_PASEO_BIN: '/x/paseo', PATH: '/bin' }, '/home/u', exists)).toBe('/x/paseo');
    expect(findProgram('node', { PATH: '/bin' }, '/home/u', exists)).toBe('/opt/homebrew/bin/node');
    expect(findProgram('other', { PATH: '' }, '/home/u', exists)).toBe('/home/u/.local/bin/other');
    expect(findProgram('paseo', { PATH: '/bin' }, '/home/u', () => false)).toBeUndefined();
  });

  test('cliBundle: $AGENT_TEAMS_BUNDLE when it exists, else the checkout\'s dist', () => {
    expect(cliBundle({ AGENT_TEAMS_BUNDLE: '/b/agent-teams.mjs' }, f => f === '/b/agent-teams.mjs')).toBe('/b/agent-teams.mjs');
    expect(cliBundle({}, f => f.endsWith('/dist/agent-teams.mjs'))).toMatch(/\/dist\/agent-teams\.mjs$/);
    expect(cliBundle({}, () => false)).toBeUndefined();
  });

  test('cliBundle: the bundle the installed ateam shim runs, else the agent-teams shim', () => {
    const home = tmp('reload');
    const was = process.env.HOME;
    try {
      process.env.HOME = home;
      mkdirSync(join(home, '.local', 'bin'), { recursive: true });
      writeFileSync(join(home, '.local', 'bin', 'agent-teams'), '#!/bin/sh\nexec node "/old/agent-teams.mjs" "$@"\n');
      expect(cliBundle({}, f => f === '/old/agent-teams.mjs')).toBe('/old/agent-teams.mjs');
      writeFileSync(join(home, '.local', 'bin', 'ateam'), '#!/bin/sh\nexec node "/new/agent-teams.mjs" "$@"\n');
      expect(cliBundle({}, f => f === '/new/agent-teams.mjs')).toBe('/new/agent-teams.mjs');
      rmSync(join(home, '.local', 'bin', 'agent-teams'));
      expect(cliBundle({}, f => f === '/new/agent-teams.mjs')).toBe('/new/agent-teams.mjs');
      writeFileSync(join(home, '.local', 'bin', 'agent-teams'), '#!/bin/sh\nexec node "/old/agent-teams.mjs" "$@"\n');
      writeFileSync(join(home, '.local', 'bin', 'ateam'), '#!/bin/sh\nexec node "/foreign/agent-teams.mjs" "$@"\necho other\n');
      expect(cliBundle({}, f => f.endsWith('/old/agent-teams.mjs') || f.startsWith('/foreign/'))).toBe('/old/agent-teams.mjs');
    } finally {
      if (was === undefined) delete process.env.HOME; else process.env.HOME = was;
      rmSync(home, { recursive: true, force: true });
    }
  });

  test('attachWith runs `team attach <team> --json` of the bundle and quotes the failed checks', async () => {
    const calls: string[] = [];
    const exec = async (file: string, args: string[]) => { calls.push([file, ...args].join(' ')); return { code: 1, stdout: JSON.stringify({ checks: [{ name: 'tools', ok: false }, { name: 'session', ok: true }] }), stderr: '', timedOut: false }; };
    expect(await attachWith(exec, 'node', '/b/a.mjs', {})('pr')).toEqual({ ok: false, detail: 'failed checks: tools' });
    expect(calls).toEqual(['node /b/a.mjs team attach pr --json']);
  });
});
