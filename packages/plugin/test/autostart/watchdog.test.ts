import { createServer, type Server } from 'node:http';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { runAutostartCommand } from '../../server/autostart/command';
import { runAutostart, type RunDeps } from '../../server/autostart/run';
import { alwaysOnTeams, fileMemory, isBridgeError, readToolsRecord, runningAgents, TOOLS_FILE, writeToolsRecord, type AlwaysOnTeam, type Memory } from '../../server/autostart/watchdog';
import { fail, fakeExec, ok, script, tmp, writeTeam } from './helpers';

const RUNNING = JSON.stringify({ localDaemon: 'running', pid: 1, listen: '127.0.0.1:6767' });
const URL = 'http://127.0.0.1:49374';
const T0 = Date.parse('2026-12-17T12:00:00Z');

/** A machine: Paseo and the opencode server up or down, each always-on agent's status, and which reloads give the agent its tools back. */
function machine(initial: { opencode: boolean; agents: Record<string, string>; hung?: boolean }) {
  const state = { ...initial, agents: { ...initial.agents }, answering: !initial.hung };
  const folders: Record<string, string> = {};
  const tick = { now: T0 };
  const fake = fakeExec((file, args) => {
    const cmd = args.join(' ');
    if (file === 'paseo' && cmd === 'daemon status --json') return ok(RUNNING);
    if (file === 'opencode' && cmd === 'service status') return state.opencode ? ok(`${URL}\n`) : fail(1, 'not running');
    if (file === 'opencode' && (cmd === 'service start' || cmd === 'service restart')) { state.opencode = true; state.answering = true; return ok(); }
    const inspect = /^agent inspect (\S+) --json$/.exec(cmd);
    if (file === 'paseo' && inspect) {
      const status = state.agents[inspect[1]];
      return status ? ok(JSON.stringify({ Id: inspect[1], Status: status, Archived: status === 'archived' })) : fail(1, `agent ${inspect[1]} not found`);
    }
    if (file === 'paseo' && cmd === 'ls --global --background --json') return ok('[]');
    const reload = /^agent reload (\S+)$/.exec(cmd);
    if (file === 'paseo' && reload) { state.agents[reload[1]] = 'idle'; return ok(); }
    return undefined;
  });
  return { ...fake, state, folders, tick };
}

const lines: string[] = [];
const teamAt = (root: string, id: string, agentId: string): AlwaysOnTeam => ({ team: id, agentId, folder: join(root, id) });
const giveTools = (team: AlwaysOnTeam, at = T0 + 1000, tools = ['task_send', 'task_list']) => { mkdirSync(team.folder, { recursive: true }); writeFileSync(join(team.folder, TOOLS_FILE), JSON.stringify({ agentId: team.agentId, at: new Date(at).toISOString(), tools })); };

const base = (m: ReturnType<typeof machine>, teams: AlwaysOnTeam[], extra: Partial<RunDeps> = {}): RunDeps => ({
  exec: m.exec, answers: async () => m.state.answering, sleep: async ms => { m.tick.now += ms; }, now: () => m.tick.now, log: l => lines.push(l),
  orchestrators: () => teams.map(t => ({ team: t.team, agentId: t.agentId })), alwaysOn: () => teams,
  attach: async team => { m.calls.push(`team attach ${team}`); return { ok: true, detail: 'checks passed' }; }, ...extra,
});

let root: string;
beforeEach(() => { lines.length = 0; root = tmp('watchdog'); });

describe('the watchdog: always-on teams', () => {
  test('everything up and the orchestrator has its tools: no reload, no attach, no LLM turn (one inspect per team)', async () => {
    const m = machine({ opencode: true, agents: { ag_w: 'idle' } });
    const team = teamAt(root, 'watch', 'ag_w');
    giveTools(team);
    const outcome = await runAutostart(base(m, [team]));
    expect(outcome).toMatchObject({ ok: true, alwaysOn: { healthy: ['watch'], repaired: [], failed: [] } });
    expect(m.calls).toEqual(['paseo daemon status --json', 'opencode service status', 'paseo agent inspect ag_w --json']);
    expect(outcome.summary).toBe('paseo running, opencode running, nothing started, always-on: 1 healthy, 0 reopened');
  });

  test('C1: the opencode server was killed: it is started, the always-on orchestrator is reloaded and attached, and its tools are verified', async () => {
    const m = machine({ opencode: false, agents: { ag_w: 'error' } });
    const team = teamAt(root, 'watch', 'ag_w');
    // the plugin's open hook writes the record when the reload reopens the session
    const attach = async (t: string) => { m.calls.push(`team attach ${t}`); giveTools(team, m.tick.now + 1); return { ok: true, detail: 'checks passed' }; };
    const outcome = await runAutostart(base(m, [team], { attach }));
    expect(outcome).toMatchObject({ ok: true, opencode: 'started', alwaysOn: { repaired: ['watch'], failed: [] }, reloaded: [] });
    const order = m.calls.filter(c => /service start|agent reload|team attach/.test(c));
    expect(order).toEqual(['opencode service start', 'paseo agent reload ag_w', 'team attach watch']);
    expect(lines.join('\n')).toMatch(/always-on watch: back, team tools verified/);
  });

  test('G7: an orchestrator in error because its model provider refuses the turns is not reloaded, and no attach runs (the plugin told the user); with no such record it is reopened as before', async () => {
    const m = machine({ opencode: true, agents: { ag_w: 'error' } });
    const team = teamAt(root, 'watch', 'ag_w');
    giveTools(team);
    writeFileSync(join(team.folder, 'provider-fault.json'), JSON.stringify({ agentId: 'ag_w', kind: 'auth', message: '[System Error] x-api-key header is required', at: T0 - 60_000 }));
    for (let i = 0; i < 3; i++) {
      const outcome = await runAutostart(base(m, [team]));
      expect(outcome.alwaysOn).toMatchObject({ healthy: ['watch'], repaired: [], failed: [] });
    }
    expect(m.calls.filter(c => /agent reload|team attach/.test(c))).toEqual([]);
    expect(lines.join('\n')).toMatch(/always-on watch: its model provider refuses the turns \(auth: \[System Error\] x-api-key header is required\); not reopened/);
    // another agent's record, or an old one, is no reason to leave it
    writeFileSync(join(team.folder, 'provider-fault.json'), JSON.stringify({ agentId: 'ag_other', kind: 'auth', message: 'x', at: T0 - 60_000 }));
    await runAutostart(base(m, [team], { attach: async t => { m.calls.push(`team attach ${t}`); giveTools(team, m.tick.now + 1); return { ok: true, detail: 'ok' }; } }));
    expect(m.calls).toContain('paseo agent reload ag_w');
  });

  test('a server that is listed but never answers is restarted, only when an always-on team needs it', async () => {
    const hung = machine({ opencode: true, agents: { ag_w: 'idle' }, hung: true });
    const team = teamAt(root, 'watch', 'ag_w');
    giveTools(team, T0 + 2000);
    const outcome = await runAutostart(base(hung, [team], { attach: async () => { giveTools(team, hung.tick.now + 1); return { ok: true, detail: 'ok' }; } }));
    expect(hung.calls).toContain('opencode service restart');
    expect(outcome.opencode).toBe('started');
    expect(outcome.alwaysOn.repaired).toEqual(['watch']);

    const normal = machine({ opencode: true, agents: {}, hung: true });
    await runAutostart(base(normal, []));
    expect(normal.calls).toEqual(['paseo daemon status --json', 'opencode service status']);
  });

  test('a slow server that answers on the second try is not restarted', async () => {
    const m = machine({ opencode: true, agents: { ag_w: 'idle' } });
    const team = teamAt(root, 'watch', 'ag_w');
    giveTools(team);
    let asked = 0;
    await runAutostart(base(m, [team], { answers: async () => ++asked >= 2 }));
    expect(m.calls.filter(c => /restart|reload/.test(c))).toEqual([]);
  });

  test('a closed orchestrator is reopened without any server having been started; a busy one with its tools is left alone', async () => {
    const m = machine({ opencode: true, agents: { ag_c: 'closed', ag_b: 'running' } });
    const closed = teamAt(root, 'closed', 'ag_c');
    const busy = teamAt(root, 'busy', 'ag_b');
    giveTools(busy);
    const attach = async (t: string) => { m.calls.push(`team attach ${t}`); giveTools(closed, m.tick.now + 1); return { ok: true, detail: 'ok' }; };
    const outcome = await runAutostart(base(m, [closed, busy], { attach }));
    expect(outcome.alwaysOn).toEqual({ healthy: ['busy'], repaired: ['closed'], failed: [] });
    expect(m.calls.filter(c => /agent reload|team attach/.test(c))).toEqual(['paseo agent reload ag_c', 'team attach closed']);
  });

  test('an orchestrator with no record of its tools is reopened, and a repair whose tools never show up is reported and not repeated for 10 minutes', async () => {
    const m = machine({ opencode: true, agents: { ag_w: 'idle' } });
    const team = teamAt(root, 'watch', 'ag_w');
    const memory: Memory = fileMemory({ AGENT_TEAMS_HOME: root });
    const first = await runAutostart(base(m, [team], { memory }));
    expect(first).toMatchObject({ ok: false, alwaysOn: { failed: ['watch'] } });
    expect(lines.join('\n')).toMatch(/the team tools did not show up/);
    const before = m.calls.filter(c => c.startsWith('paseo agent reload')).length;
    m.tick.now += 2 * 60_000;
    await runAutostart(base(m, [team], { memory }));
    expect(m.calls.filter(c => c.startsWith('paseo agent reload')).length).toBe(before);
    expect(lines.join('\n')).toMatch(/last repair did not verify/);
    m.tick.now += 10 * 60_000;
    await runAutostart(base(m, [team], { memory }));
    expect(m.calls.filter(c => c.startsWith('paseo agent reload')).length).toBe(before + 1);
  });

  test('a team whose repair another pass holds (the plugin after a reload) is left to it: no inspect, no reload, no attach; the claim is released after a team it took', async () => {
    const m = machine({ opencode: true, agents: { ag_a: 'closed', ag_b: 'closed' } });
    const a = teamAt(root, 'a', 'ag_a');
    const b = teamAt(root, 'b', 'ag_b');
    const taken: string[] = [];
    const released: string[] = [];
    const claim = async (t: AlwaysOnTeam) => (t.team === 'a' ? undefined : (taken.push(t.team), () => { released.push(t.team); }));
    const attach = async (t: string) => { m.calls.push(`team attach ${t}`); giveTools(b, m.tick.now + 1); return { ok: true, detail: 'ok' }; };
    const outcome = await runAutostart(base(m, [a, b], { attach, claim }));
    expect(outcome.alwaysOn).toEqual({ healthy: [], repaired: ['b'], failed: [] });
    expect(m.calls.filter(c => /ag_a|team attach a/.test(c))).toEqual([]);
    expect(taken).toEqual(['b']);
    expect(released).toEqual(['b']);
    expect(lines.join('\n')).toContain('always-on a: another pass is repairing it');
  });

  test('Paseo not answering about an agent repairs nothing', async () => {
    const m = machine({ opencode: true, agents: {} });
    const exec: RunDeps['exec'] = async (file, args, o) => (args[0] === 'agent' && args[1] === 'inspect' ? { code: null, stdout: '', stderr: '', timedOut: true } : m.exec(file, args, o));
    const outcome = await runAutostart(base(m, [teamAt(root, 'watch', 'ag_w')], { exec }));
    expect(outcome.alwaysOn.failed).toEqual(['watch']);
    expect(m.calls.filter(c => /reload|attach/.test(c))).toEqual([]);
  });

  test('an unreadable Paseo answer is reopened anyway when a server was started (every binding was lost), never otherwise', async () => {
    const silent = (m: ReturnType<typeof machine>): RunDeps['exec'] => async (file, args, o) => (args[0] === 'agent' && args[1] === 'inspect' ? { code: null, stdout: '', stderr: '', timedOut: true } : m.exec(file, args, o));
    const team = teamAt(root, 'watch', 'ag_w');
    const down = machine({ opencode: false, agents: { ag_w: 'idle' } });
    const outcome = await runAutostart(base(down, [team], { exec: silent(down), attach: async t => { down.calls.push(`team attach ${t}`); giveTools(team, down.tick.now + 1); return { ok: true, detail: 'ok' }; } }));
    expect(down.calls.filter(c => /agent reload|attach/.test(c))).toEqual(['paseo agent reload ag_w', 'team attach watch']);
    expect(outcome.alwaysOn).toMatchObject({ repaired: ['watch'], failed: [] });

    const up = machine({ opencode: true, agents: { ag_w: 'idle' } });
    const quiet = await runAutostart(base(up, [team], { exec: silent(up) }));
    expect(up.calls.filter(c => /agent reload|attach/.test(c))).toEqual([]);
    expect(quiet.alwaysOn.failed).toEqual(['watch']);
  });

  test('normal teams are unchanged: reopened only when a server was started, never by the watchdog', async () => {
    const up = machine({ opencode: true, agents: { ag_n: 'closed' } });
    const normal = [{ team: 'n', agentId: 'ag_n' }];
    await runAutostart({ ...base(up, []), orchestrators: () => normal, alwaysOn: () => [] });
    expect(up.calls).toEqual(['paseo daemon status --json', 'opencode service status']);

    const down = machine({ opencode: false, agents: {} });
    const outcome = await runAutostart({ ...base(down, []), orchestrators: () => normal, alwaysOn: () => [] });
    expect(outcome.reloaded).toEqual(['ag_n']);
    expect(down.calls.filter(c => /reload/.test(c))).toEqual(['paseo agent reload ag_n']);
  });

  test('an always-on orchestrator is not reloaded twice when a server was started: the watchdog owns it', async () => {
    const m = machine({ opencode: false, agents: { ag_w: 'idle', ag_n: 'idle' } });
    const team = teamAt(root, 'watch', 'ag_w');
    const attach = async () => { giveTools(team, m.tick.now + 1); return { ok: true, detail: 'ok' }; };
    const outcome = await runAutostart({ ...base(m, [team], { attach }), orchestrators: () => [{ team: 'watch', agentId: 'ag_w' }, { team: 'n', agentId: 'ag_n' }] });
    expect(outcome.reloaded).toEqual(['ag_n']);
    expect(m.calls.filter(c => c === 'paseo agent reload ag_w')).toHaveLength(1);
  });
});

const BRIDGE = 'the orchestrator ag_w is closed and Paseo could not reload it (Cannot connect the Paseo tool bridge to OpenCode ... agent_refresh_failed). Nothing was changed.';

describe('the watchdog: the Paseo tool bridge cannot connect', () => {
  /** `paseo agent reload` fails with the bridge error until the server was restarted (`restart`); `team attach --recover` works when `recover` is set. */
  const bridgeWorld = (agents: Record<string, string>, fix: { restart?: boolean; recover?: boolean }, teams: AlwaysOnTeam[]) => {
    const m = machine({ opencode: true, agents });
    let restarts = 0;
    const exec: RunDeps['exec'] = async (file, args, o) => {
      const cmd = args.join(' ');
      if (file === 'opencode' && cmd === 'service restart') { restarts++; m.calls.push('opencode service restart'); return ok(); }
      if (file === 'paseo' && /^agent reload /.test(cmd) && !(fix.restart && restarts > 0)) { m.calls.push(`paseo ${cmd}`); return fail(1, BRIDGE); }
      return m.exec(file, args, o);
    };
    const attach = async (t: string, options?: { recover?: boolean }) => {
      m.calls.push(`team attach ${t}${options?.recover ? ' --recover' : ''}`);
      const team = teams.find(x => x.team === t)!;
      if (options?.recover ? fix.recover : fix.restart && restarts > 0) { giveTools(team, m.tick.now + 1); return { ok: true, detail: 'checks passed' }; }
      return { ok: false, detail: BRIDGE };
    };
    return { m, exec, attach, restarts: () => restarts };
  };
  const steps = (calls: string[]) => calls.filter(c => /service restart|agent reload|team attach/.test(c));

  test('reload fails with the bridge error: the server is restarted once, the reload retried, then team attach', async () => {
    const team = teamAt(root, 'watch', 'ag_w');
    const w = bridgeWorld({ ag_w: 'closed' }, { restart: true }, [team]);
    const outcome = await runAutostart(base(w.m, [team], { exec: w.exec, attach: w.attach }));
    expect(steps(w.m.calls)).toEqual(['paseo agent reload ag_w', 'opencode service restart', 'paseo agent reload ag_w', 'team attach watch']);
    expect(outcome.alwaysOn.repaired).toEqual(['watch']);
    expect(lines.join('\n')).toMatch(/tool bridge could not connect to OpenCode; restarting the opencode server once/);
  });

  test('still a bridge error after the restart and retry: it runs team attach <team> --recover, and logs each step', async () => {
    const team = teamAt(root, 'watch', 'ag_w');
    const w = bridgeWorld({ ag_w: 'closed' }, { recover: true }, [team]);
    const outcome = await runAutostart(base(w.m, [team], { exec: w.exec, attach: w.attach }));
    expect(steps(w.m.calls)).toEqual(['paseo agent reload ag_w', 'opencode service restart', 'paseo agent reload ag_w', 'team attach watch --recover']);
    expect(outcome.alwaysOn.repaired).toEqual(['watch']);
    const log = lines.join('\n');
    expect(log).toMatch(/restarting the opencode server once/);
    expect(log).toMatch(/bridge still fails; falling back to team attach --recover/);
    expect(log).toMatch(/team attach --recover ok/);
    expect(log).toMatch(/back, team tools verified/);
  });

  test('nothing works: it is reported failed, and the server was restarted only once for two teams', async () => {
    const one = teamAt(root, 'one', 'ag_1');
    const two = teamAt(root, 'two', 'ag_2');
    const w = bridgeWorld({ ag_1: 'closed', ag_2: 'closed' }, {}, [one, two]);
    const outcome = await runAutostart(base(w.m, [one, two], { exec: w.exec, attach: w.attach }));
    expect(outcome).toMatchObject({ ok: false, alwaysOn: { failed: ['one', 'two'] } });
    expect(w.restarts()).toBe(1);
    expect(steps(w.m.calls)).toEqual([
      'paseo agent reload ag_1', 'opencode service restart', 'paseo agent reload ag_1', 'team attach one --recover',
      'paseo agent reload ag_2', 'team attach two --recover',
    ]);
  });

  test('a restart by the watchdog loses every binding: the healthy always-on team and the normal teams are reopened too', async () => {
    const sick = teamAt(root, 'sick', 'ag_s');
    const fine = teamAt(root, 'fine', 'ag_f');
    giveTools(fine, T0 - 1);
    const w = bridgeWorld({ ag_s: 'closed', ag_f: 'idle', ag_n: 'idle' }, { restart: true }, [sick, fine]);
    const attach = async (t: string, o?: { recover?: boolean }) => { const r = await w.attach(t, o); if (r.ok) giveTools(teamAt(root, t, t === 'sick' ? 'ag_s' : 'ag_f'), w.m.tick.now + 1); return r; };
    const outcome = await runAutostart({ ...base(w.m, [fine, sick], { exec: w.exec, attach }), orchestrators: () => [{ team: 'n', agentId: 'ag_n' }, { team: 'sick', agentId: 'ag_s' }, { team: 'fine', agentId: 'ag_f' }] });
    expect(outcome.alwaysOn.repaired.sort()).toEqual(['fine', 'sick']);
    expect(outcome.reloaded).toEqual(['ag_n']);
    expect(w.m.calls).toContain('paseo agent reload ag_f');
  });

  test('A repaired first, then B hits the bridge error and the server is restarted: A, which lost its binding with it, is reopened again', async () => {
    const a = teamAt(root, 'a', 'ag_a');
    const b = teamAt(root, 'b', 'ag_b');
    const m = machine({ opencode: true, agents: { ag_a: 'closed', ag_b: 'closed', ag_n: 'idle' } });
    let restarts = 0;
    const exec: RunDeps['exec'] = async (file, args, o) => {
      const cmd = args.join(' ');
      if (file === 'opencode' && cmd === 'service restart') { restarts++; m.calls.push('opencode service restart'); return ok(); }
      if (file === 'paseo' && cmd === 'agent reload ag_b' && restarts === 0) { m.calls.push(`paseo ${cmd}`); return fail(1, BRIDGE); }
      return m.exec(file, args, o);
    };
    const attach = async (t: string) => { m.calls.push(`team attach ${t}`); giveTools(t === 'a' ? a : b, m.tick.now + 1); return { ok: true, detail: 'checks passed' }; };
    const outcome = await runAutostart({ ...base(m, [a, b], { exec, attach }), orchestrators: () => [{ team: 'n', agentId: 'ag_n' }, { team: 'a', agentId: 'ag_a' }, { team: 'b', agentId: 'ag_b' }] });
    expect(m.calls.filter(c => /service restart|agent reload|team attach/.test(c))).toEqual([
      'paseo agent reload ag_a', 'team attach a',
      'paseo agent reload ag_b', 'opencode service restart', 'paseo agent reload ag_b', 'team attach b',
      'paseo agent reload ag_n',
      'paseo agent reload ag_a', 'team attach a',
    ]);
    expect(outcome.alwaysOn.repaired.sort()).toEqual(['a', 'b']);
    expect(outcome.alwaysOn.failed).toEqual([]);
    expect(outcome.ok).toBe(true);
  });

  test('a sick team triggers the restart, a team after it looks healthy (idle, stale tools record): it is reloaded and attached too, once', async () => {
    const sick = teamAt(root, 'sick', 'ag_s');
    const later = teamAt(root, 'later', 'ag_l');
    giveTools(later, T0 - 1);
    const w = bridgeWorld({ ag_s: 'closed', ag_l: 'idle' }, { restart: true }, [sick, later]);
    const attach = async (t: string, o?: { recover?: boolean }) => { const r = await w.attach(t, o); if (r.ok) giveTools(t === 'sick' ? sick : later, w.m.tick.now + 1); return r; };
    const outcome = await runAutostart(base(w.m, [sick, later], { exec: w.exec, attach }));
    expect(steps(w.m.calls)).toEqual([
      'paseo agent reload ag_s', 'opencode service restart', 'paseo agent reload ag_s', 'team attach sick',
      'paseo agent reload ag_l', 'team attach later',
    ]);
    expect(outcome.alwaysOn.repaired.sort()).toEqual(['later', 'sick']);
    expect(outcome.alwaysOn.healthy).toEqual([]);
    expect(w.restarts()).toBe(1);
  });

  test('a silent server with only paused always-on teams is not restarted', async () => {
    const hung = machine({ opencode: true, agents: { ag_p: 'closed' }, hung: true });
    const paused = { ...teamAt(root, 'paused', 'ag_p'), paused: true };
    const outcome = await runAutostart(base(hung, [paused]));
    expect(hung.calls).not.toContain('opencode service restart');
    expect(hung.calls.filter(c => /ag_p|attach/.test(c))).toEqual([]);
    expect(lines.join('\n')).toMatch(/every always-on team is paused/);
    expect(outcome.opencode).toBe('running');
  });

  test('a paused always-on team is not inspected, reloaded or attached, even when a server was started', async () => {
    const m = machine({ opencode: false, agents: { ag_p: 'closed' } });
    const paused = { ...teamAt(root, 'paused', 'ag_p'), paused: true };
    const outcome = await runAutostart({ ...base(m, [paused]), orchestrators: () => [{ team: 'paused', agentId: 'ag_p' }] });
    expect(m.calls.filter(c => /ag_p|attach/.test(c))).toEqual([]);
    expect(outcome.alwaysOn).toEqual({ healthy: [], repaired: [], failed: [] });
    expect(lines.join('\n')).toMatch(/paused, left alone/);
  });
});

describe('the tools record and the always-on list', () => {
  test('the plugin writes it, the watchdog reads it; a broken file reads as none', () => {
    writeToolsRecord(join(root, 'x'), 'ag_1', ['task_send'], new Date('2026-12-17T12:00:00Z'));
    expect(readToolsRecord(join(root, 'x'))).toEqual({ agentId: 'ag_1', at: '2026-12-17T12:00:00.000Z', tools: ['task_send'] });
    writeFileSync(join(root, 'x', TOOLS_FILE), '{nope');
    expect(readToolsRecord(join(root, 'x'))).toBeUndefined();
    expect(readToolsRecord(join(root, 'missing'))).toBeUndefined();
  });

  test('alwaysOnTeams lists live always-on teams (paused ones marked), not ended or normal ones', () => {
    const teams = join(root, 'teams');
    writeTeam(teams, 'a', { alwaysOn: { dailyBudget: 5, since: 'x' } });
    writeTeam(teams, 'b', { alwaysOn: { dailyBudget: 5, since: 'x', pausedAt: 'y' } });
    writeTeam(teams, 'c');
    writeTeam(teams, 'd', { alwaysOn: { dailyBudget: 5, since: 'x' }, endedAt: 'now' });
    const found = alwaysOnTeams({ AGENT_TEAMS_HOME: root, XDG_STATE_HOME: join(root, 'xdg') });
    expect(found.map(t => [t.team, t.paused ?? false]).sort()).toEqual([['a', false], ['b', true]]);
  });
});

describe('C1 end to end: stub paseo and opencode programs, the real command, a stub bundle for `team attach`', () => {
  let dir: string;
  let server: Server;
  let env: NodeJS.ProcessEnv;
  const read = (name: string) => (existsSync(join(dir, name)) ? readFileSync(join(dir, name), 'utf8') : '');

  beforeEach(async () => {
    dir = tmp('watchdog-e2e');
    mkdirSync(join(dir, 'bin'));
    mkdirSync(join(dir, 'state'));
    server = createServer((_, res) => { res.end('ok'); });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    script(join(dir, 'bin', 'paseo'), `echo "paseo $*" >> "${dir}/calls"
case "$*" in
  "daemon status --json") echo '${RUNNING}' ;;
  "agent inspect ag_watch --json") echo "{\\"Status\\":\\"$(cat "${dir}/state/agent")\\",\\"Archived\\":false}" ;;
  "agent reload ag_watch") echo idle > "${dir}/state/agent" ;;
  *) exit 9 ;;
esac`);
    script(join(dir, 'bin', 'opencode'), `echo "opencode $*" >> "${dir}/calls"
case "$*" in
  "service status") if [ -f "${dir}/state/oc-up" ]; then echo "${url}"; else exit 1; fi ;;
  "service start") touch "${dir}/state/oc-up" ;;
  *) exit 9 ;;
esac`);
    // the bundle: `team attach watch --json` is what the plugin's open hook would follow, so it writes the tools record
    writeFileSync(join(dir, 'bundle.mjs'), `import { writeFileSync } from 'node:fs';
writeFileSync(${JSON.stringify(join(dir, 'home', 'teams', 'watch', TOOLS_FILE))}, JSON.stringify({ agentId: 'ag_watch', at: new Date().toISOString(), tools: ['task_send'] }));
console.log(JSON.stringify({ ok: true, checks: [] }));`);
    writeTeam(join(dir, 'home', 'teams'), 'watch', { alwaysOn: { dailyBudget: 5, since: 'x' } }, 'ag_watch');
    writeFileSync(join(dir, 'state', 'agent'), 'idle\n');
    writeFileSync(join(dir, 'state', 'oc-up'), '');
    env = { PATH: '/usr/bin:/bin', AGENT_TEAMS_HOME: join(dir, 'home'), XDG_STATE_HOME: join(dir, 'xdg'), AGENT_TEAMS_PASEO_BIN: join(dir, 'bin', 'paseo'), AGENT_TEAMS_OPENCODE_BIN: join(dir, 'bin', 'opencode') };
  });
  afterEach(() => new Promise<void>(resolve => server.close(() => resolve())));

  const tick = () => runAutostartCommand('run', {}, { env, bundle: join(dir, 'bundle.mjs'), sleep: async () => {} });

  test('first tick: the orchestrator has no tools record yet, so it is reopened and attached, and the record shows up', async () => {
    expect((await tick()).code).toBe(0);
    expect(read('calls')).toMatch(/paseo agent reload ag_watch/);
    expect(readToolsRecord(join(dir, 'home', 'teams', 'watch'))).toMatchObject({ agentId: 'ag_watch', tools: ['task_send'] });
  });

  test('the server is killed: the next tick starts it, reopens the orchestrator, and verifies its tools; the tick after that does nothing', async () => {
    await tick();
    rmSync(join(dir, 'state', 'oc-up'));
    rmSync(join(dir, 'home', 'teams', 'watch', TOOLS_FILE));
    writeFileSync(join(dir, 'calls'), '');
    expect((await tick()).code).toBe(0);
    const calls = read('calls').trim().split('\n');
    expect(calls.filter(c => /service start|agent reload/.test(c))).toEqual(['opencode service start', 'paseo agent reload ag_watch']);
    expect(readToolsRecord(join(dir, 'home', 'teams', 'watch'))?.tools).toContain('task_send');
    expect(readFileSync(join(dir, 'home', 'logs', 'autostart.log'), 'utf8')).toMatch(/always-on watch: back, team tools verified/);

    writeFileSync(join(dir, 'calls'), '');
    expect((await tick()).code).toBe(0);
    expect(read('calls').trim().split('\n')).toEqual(['paseo daemon status --json', 'opencode service status', 'paseo agent inspect ag_watch --json']);
  });
});

describe('the watchdog: a Paseo tool definition that the server refuses (the 01:08 outage)', () => {
  const CONFLICT = 'Error: Conflicting Paseo tool definition: tell_user';
  const DOWN = 'the orchestrator ag_w is closed and Paseo could not reload it (Cannot reach OpenCode v2 server; agent_refresh_failed). Nothing was changed.';

  test('what counts: the definition conflict and the bind wrapper; a server that cannot be reached is no cause a restart cures', () => {
    expect(isBridgeError(CONFLICT)).toBe(true);
    expect(isBridgeError('Cannot connect the Paseo tool bridge to OpenCode: bind failed')).toBe(true);
    expect(isBridgeError(`Cannot connect the Paseo tool bridge to OpenCode (${CONFLICT})`)).toBe(true);
    expect(isBridgeError(DOWN)).toBe(false);
    expect(isBridgeError('agent_refresh_failed')).toBe(false);
    expect(isBridgeError('Cannot connect the Paseo tool bridge to OpenCode: Cannot reach OpenCode v2 server')).toBe(false);
  });

  /** The reload works; `team attach` says the conflict until the server was restarted. */
  const world = (detail: string, teams: AlwaysOnTeam[], extra: { running?: number[]; probeFails?: boolean; raw?: string[] } = {}) => {
    const m = machine({ opencode: true, agents: { ag_w: 'closed' } });
    let restarts = 0;
    const events: string[] = [];
    const exec: RunDeps['exec'] = async (file, args, o) => {
      const cmd = args.join(' ');
      if (file === 'opencode' && cmd === 'service restart') { restarts++; events.push('restart'); m.calls.push('opencode service restart'); return ok(); }
      if (file === 'paseo' && cmd === 'ls --global --background --json') {
        if (extra.probeFails) { events.push('running ?'); return fail(1, 'paseo ls failed'); }
        if (extra.raw?.length) { events.push('probe raw'); return ok(extra.raw.shift()!); }
        const n = extra.running?.shift() ?? 0; events.push(`running ${n}`);
        return ok(JSON.stringify([...Array.from({ length: n }, (_, i) => ({ id: `a${i}`, status: i % 2 ? 'idle' : 'running', backgroundWork: { count: i % 2 } })), { id: 'z', status: 'idle', backgroundWork: { count: 0 } }]));
      }
      return m.exec(file, args, o);
    };
    const attach = async (t: string, options?: { recover?: boolean }) => {
      m.calls.push(`team attach ${t}${options?.recover ? ' --recover' : ''}`);
      if (restarts > 0 || options?.recover) { giveTools(teams.find(x => x.team === t)!, m.tick.now + 1); return { ok: true, detail: 'checks passed' }; }
      return { ok: false, detail };
    };
    const warned: string[] = [];
    const warn = async (team: AlwaysOnTeam, text: string) => { events.push('warn'); warned.push(`${team.team}: ${text}`); };
    return { m, exec, attach, warn, warned, events, restarts: () => restarts };
  };
  const restarts = (calls: string[]) => calls.filter(c => c === 'opencode service restart');

  test('a conflict in the attach step restarts the server at once (it was ignored before: only "tool bridge" counted)', async () => {
    const team = teamAt(root, 'watch', 'ag_w');
    const w = world(CONFLICT, [team]);
    const outcome = await runAutostart(base(w.m, [team], { exec: w.exec, attach: w.attach, warn: w.warn }));
    expect(restarts(w.m.calls)).toHaveLength(1);
    expect(outcome.alwaysOn.repaired).toEqual(['watch']);
  });

  test('a server that cannot be reached is not restarted by the watchdog: a restart would only end every running turn', async () => {
    const team = teamAt(root, 'watch', 'ag_w');
    const w = world(DOWN, [team]);
    await runAutostart(base(w.m, [team], { exec: w.exec, attach: async (t) => { w.m.calls.push(`team attach ${t}`); return { ok: false, detail: DOWN }; }, warn: w.warn }));
    expect(restarts(w.m.calls)).toHaveLength(0);
    expect(w.warned).toEqual([]);
  });

  test('the user is told before the restart, with what it ends', async () => {
    const team = teamAt(root, 'watch', 'ag_w');
    const w = world(CONFLICT, [team]);
    await runAutostart(base(w.m, [team], { exec: w.exec, attach: w.attach, warn: w.warn }));
    expect(w.events.indexOf('warn')).toBeGreaterThanOrEqual(0);
    expect(w.events.indexOf('warn')).toBeLessThan(w.events.indexOf('restart'));
    expect(w.warned[0]).toMatch(/^watch: .*restarted once.*No turn is running/);
  });

  test('it waits for the running turns to end, looking every 10 s, and restarts when none is running', async () => {
    const team = teamAt(root, 'watch', 'ag_w');
    const w = world(CONFLICT, [team], { running: [3, 2, 0] });
    const before = w.m.tick.now;
    await runAutostart(base(w.m, [team], { exec: w.exec, attach: w.attach, warn: w.warn }));
    expect(w.events.filter(e => e.startsWith('running'))).toEqual(['running 3', 'running 2', 'running 0', 'running 0']);
    expect(w.events.at(-1)).toBe('restart');
    expect(w.m.tick.now - before).toBeGreaterThanOrEqual(20_000);
    expect(lines.join('\n')).toMatch(/no turn is running/);
  });

  test('it does not wait for ever, and it does not restart over a running turn: after a minute of activity the restart is put off', async () => {
    const team = teamAt(root, 'watch', 'ag_w');
    const w = world(CONFLICT, [team], { running: Array.from({ length: 50 }, () => 4) });
    const before = w.m.tick.now;
    const outcome = await runAutostart(base(w.m, [team], { exec: w.exec, attach: w.attach, warn: w.warn }));
    expect(restarts(w.m.calls)).toHaveLength(0);
    expect(w.warned).toEqual([]);
    expect(w.m.tick.now - before).toBeLessThan(5 * 60_000);
    expect(lines.join('\n')).toMatch(/\d agent\(s\) still active after 60s; the opencode server is not restarted now/);
    expect(w.m.calls).toContain('team attach watch --recover');
    expect(outcome.alwaysOn.repaired).toEqual(['watch']);
  });

  test('when Paseo cannot say what is running, that counts as busy: no restart, and no false "no turn is running"', async () => {
    const team = teamAt(root, 'watch', 'ag_w');
    const w = world(CONFLICT, [team], { probeFails: true });
    await runAutostart(base(w.m, [team], { exec: w.exec, attach: w.attach, warn: w.warn }));
    expect(restarts(w.m.calls)).toHaveLength(0);
    expect(w.warned).toEqual([]);
    expect(lines.join('\n')).toMatch(/Paseo cannot say whether a turn is running/);
    expect(lines.join('\n')).not.toMatch(/no turn is running/);
  });

  test('an agent record whose status Paseo does not say counts as unknown, not idle: no restart (T-750 case 2)', async () => {
    const team = teamAt(root, 'watch', 'ag_w');
    const w = world(CONFLICT, [team], { raw: Array.from({ length: 20 }, () => JSON.stringify([{ id: 'busy-or-idle', status: 'unknown' }])) });
    await runAutostart(base(w.m, [team], { exec: w.exec, attach: w.attach, warn: w.warn }));
    expect(restarts(w.m.calls)).toHaveLength(0);
    expect(w.warned).toEqual([]);
    expect(lines.join('\n')).toMatch(/Paseo cannot say whether a turn is running/);
  });

  test('a turn that starts while the user is being told puts the restart off: the probe is repeated right before it (T-750 case 1)', async () => {
    const team = teamAt(root, 'watch', 'ag_w');
    const idle = JSON.stringify([{ id: 'a', status: 'idle' }]);
    const started = JSON.stringify([{ id: 'a', status: 'running' }]);
    const w = world(CONFLICT, [team], { raw: [idle, started] });
    const outcome = await runAutostart(base(w.m, [team], { exec: w.exec, attach: w.attach, warn: w.warn }));
    expect(w.events.filter(e => e === 'warn' || e === 'probe raw' || e === 'restart')).toEqual(['probe raw', 'warn', 'probe raw']);
    expect(restarts(w.m.calls)).toHaveLength(0);
    expect(lines.join('\n')).toMatch(/1 agent\(s\) became active while the user was told; the opencode server is not restarted now/);
    expect(w.m.calls).toContain('team attach watch --recover');
    expect(outcome.alwaysOn.repaired).toEqual(['watch']);
  });

  test('a probe that cannot answer right before the restart also puts it off', async () => {
    const team = teamAt(root, 'watch', 'ag_w');
    const w = world(CONFLICT, [team], { raw: [JSON.stringify([]), 'not json'] });
    await runAutostart(base(w.m, [team], { exec: w.exec, attach: w.attach, warn: w.warn }));
    expect(restarts(w.m.calls)).toHaveLength(0);
  });

  test('the activity probe looks at every directory and counts background work as active; what it cannot read is unknown, not zero', async () => {
    const asked: string[] = [];
    const list = (stdout: string, code = 0) => async (_f: string, args: string[]) => { asked.push(args.join(' ')); return { code, stdout, stderr: '', timedOut: false } as never; };
    const agents = [{ status: 'idle', backgroundWork: { count: 0 } }, { status: 'idle', backgroundWork: { count: 2 } }, { status: 'running', backgroundWork: { count: 0 } }, { status: 'idle' }];
    expect(await runningAgents(list(JSON.stringify(agents)), 'paseo', 1000)).toBe(2);
    expect(asked).toEqual(['ls --global --background --json']);
    expect(await runningAgents(list('[]'), 'paseo', 1000)).toBe(0);
    expect(await runningAgents(list('not json'), 'paseo', 1000)).toBeUndefined();
    expect(await runningAgents(list('{}'), 'paseo', 1000)).toBeUndefined();
    expect(await runningAgents(list('[]', 1), 'paseo', 1000)).toBeUndefined();
    expect(await runningAgents(list(JSON.stringify([{ status: 'idle' }, { status: 'unknown' }])), 'paseo', 1000)).toBeUndefined();
    expect(await runningAgents(list(JSON.stringify([{ status: 'running' }, {}])), 'paseo', 1000)).toBeUndefined();
    expect(await runningAgents(list(JSON.stringify([{ status: 'initializing' }])), 'paseo', 1000)).toBeUndefined();
    expect(await runningAgents(list(JSON.stringify([{ status: 'idle', backgroundWork: { count: 'x' } }])), 'paseo', 1000)).toBeUndefined();
    expect(await runningAgents(list(JSON.stringify([{ status: 'closed' }, { status: 'error' }, { status: 'idle', backgroundWork: { count: 0 } }])), 'paseo', 1000)).toBe(0);
  });

  test('a restart within 30 minutes of the last one is not repeated: the team is recovered by team attach --recover instead', async () => {
    const team = teamAt(root, 'watch', 'ag_w');
    const store: Record<string, number> = {};
    const memory: Memory = { get: k => store[k], set: (k, at) => { if (at === undefined) delete store[k]; else store[k] = at; } };
    const first = world(CONFLICT, [team]);
    await runAutostart(base(first.m, [team], { exec: first.exec, attach: first.attach, warn: first.warn, memory }));
    expect(restarts(first.m.calls)).toHaveLength(1);

    const second = world(CONFLICT, [team]);
    second.m.tick.now = first.m.tick.now + 12 * 60_000;
    // the second server never gets fixed by a restart: only a recover works
    const outcome = await runAutostart(base(second.m, [team], { exec: second.exec, attach: second.attach, warn: second.warn, memory }));
    expect(restarts(second.m.calls)).toHaveLength(0);
    expect(second.m.calls).toContain('team attach watch --recover');
    expect(outcome.alwaysOn.repaired).toEqual(['watch']);
    expect(lines.join('\n')).toMatch(/not restarted again/);
  });
});
