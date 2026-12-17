import { createServer, type Server } from 'node:http';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { runAutostartCommand } from '../../server/autostart/command';
import { runAutostart, type RunDeps } from '../../server/autostart/run';
import { alwaysOnTeams, fileMemory, readToolsRecord, TOOLS_FILE, writeToolsRecord, type AlwaysOnTeam, type Memory } from '../../server/autostart/watchdog';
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

  test('Paseo not answering about an agent repairs nothing', async () => {
    const m = machine({ opencode: true, agents: {} });
    const exec: RunDeps['exec'] = async (file, args, o) => (args[0] === 'agent' && args[1] === 'inspect' ? { code: null, stdout: '', stderr: '', timedOut: true } : m.exec(file, args, o));
    const outcome = await runAutostart(base(m, [teamAt(root, 'watch', 'ag_w')], { exec }));
    expect(outcome.alwaysOn.failed).toEqual(['watch']);
    expect(m.calls.filter(c => /reload|attach/.test(c))).toEqual([]);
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
    const attach = async (t: string) => { giveTools(team, m.tick.now + 1); return { ok: true, detail: 'ok' }; };
    const outcome = await runAutostart({ ...base(m, [team], { attach }), orchestrators: () => [{ team: 'watch', agentId: 'ag_w' }, { team: 'n', agentId: 'ag_n' }] });
    expect(outcome.reloaded).toEqual(['ag_n']);
    expect(m.calls.filter(c => c === 'paseo agent reload ag_w')).toHaveLength(1);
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

  test('alwaysOnTeams lists live teams flagged always-on, not ended or normal ones', () => {
    const teams = join(root, 'teams');
    writeTeam(teams, 'a', { alwaysOn: true });
    writeTeam(teams, 'b', { charter: { alwaysOn: true } });
    writeTeam(teams, 'c');
    writeTeam(teams, 'd', { alwaysOn: true, endedAt: 'now' });
    expect(alwaysOnTeams({ AGENT_TEAMS_HOME: root, XDG_STATE_HOME: join(root, 'xdg') }).map(t => t.team).sort()).toEqual(['a', 'b']);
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
    writeTeam(join(dir, 'home', 'teams'), 'watch', { alwaysOn: true }, 'ag_watch');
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
