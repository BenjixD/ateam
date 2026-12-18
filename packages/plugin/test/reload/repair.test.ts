import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { attachWith, cliBundle, findProgram, repairAfterLoad, setAsideToolRecords, type RepairDeps } from '../../server/reload/repair';
import { readToolsRecord, writeToolsRecord, type AlwaysOnTeam, type Memory } from '../../server/autostart/watchdog';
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
  };
  return { deps, calls: fake.calls, attached };
}

beforeEach(() => { root = tmp('reload'); clock = T0; lines = []; });
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe('a plugin reload and the always-on orchestrators (G7, C1, C4)', () => {
  test('the stale tools record is set aside, the orchestrator is reloaded and attached with no model turn, and its tools are verified', async () => {
    const a = team('pr');
    clock = T0 - 3600_000;
    hasTeamTools(a);
    clock = T0;
    const m = daemon([a]);
    const outcome = await repairAfterLoad(m.deps);
    expect(outcome).toMatchObject({ invalidated: ['pr'], repaired: ['pr'], failed: [] });
    expect(m.calls).toEqual(['paseo agent inspect ag_pr --json', 'paseo agent reload ag_pr', 'team attach pr']);
    expect(readToolsRecord(a.folder)!.at).toBe(new Date(T0).toISOString());
    expect(lines.join('\n')).toMatch(/team tools of 1 always-on.*no model turn/);
    expect(lines.join('\n')).toContain('1 reopened with their tools verified, 0 not');
  });

  test('an orchestrator that cannot be repaired is reported, its record stays set aside, so the autostart job finds it without tools and retries', async () => {
    const a = team('pr');
    hasTeamTools(a);
    const m = daemon([a], { attachWorks: false });
    const outcome = await repairAfterLoad(m.deps);
    expect(outcome).toMatchObject({ repaired: [], failed: ['pr'] });
    expect(readToolsRecord(a.folder)).toBeUndefined();
    expect(lines.join('\n')).toContain('0 reopened with their tools verified, 1 not (the autostart job retries those)');
  });

  test('a paused team is left exactly as it is: record kept, no call about it', async () => {
    const paused = team('slack', { paused: true });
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
    hasTeamTools(a);
    const memory: Memory = { get: () => clock - 60_000, set: () => undefined };
    const m = daemon([a]);
    const outcome = await repairAfterLoad({ ...m.deps, memory });
    expect(outcome.failed).toEqual(['pr']);
    expect(m.attached).toEqual([]);
  });
});

describe('the pieces', () => {
  test('setAsideToolRecords skips paused teams and does not fail on a team without a record', () => {
    const a = team('a');
    const b = team('b', { paused: true });
    hasTeamTools(b);
    expect(setAsideToolRecords([a, b])).toEqual(['a']);
    expect(readToolsRecord(b.folder)).toBeDefined();
  });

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

  test('attachWith runs `team attach <team> --json` of the bundle and quotes the failed checks', async () => {
    const calls: string[] = [];
    const exec = async (file: string, args: string[]) => { calls.push([file, ...args].join(' ')); return { code: 1, stdout: JSON.stringify({ checks: [{ name: 'tools', ok: false }, { name: 'session', ok: true }] }), stderr: '', timedOut: false }; };
    expect(await attachWith(exec, 'node', '/b/a.mjs', {})('pr')).toEqual({ ok: false, detail: 'failed checks: tools' });
    expect(calls).toEqual(['node /b/a.mjs team attach pr --json']);
  });
});
