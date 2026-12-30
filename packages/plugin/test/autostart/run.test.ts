import { createServer, type Server } from 'node:http';
import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { runAutostartCommand } from '../../server/autostart/command';
import { runCommand } from '../../server/autostart/exec';
import { lastRun } from '../../server/autostart/log';
import { liveOrchestrators, runAutostart, type RunDeps } from '../../server/autostart/run';
import { fail, fakeExec, ok, script, tmp, writeTeam } from './helpers';

const RUNNING = JSON.stringify({ localDaemon: 'running', pid: 1, listen: '127.0.0.1:6767' });
const STOPPED = JSON.stringify({ localDaemon: 'stopped', pid: null, listen: null });

/** A world the fake exec answers from: what is up, and what starting it does. */
function world(initial: { paseo: boolean; opencode: boolean; startFailsPaseo?: boolean; startFailsOpencode?: boolean }) {
  const state = { ...initial };
  const fake = fakeExec((file, args) => {
    const cmd = args.join(' ');
    if (file === 'paseo' && cmd === 'daemon status --json') return ok(state.paseo ? RUNNING : STOPPED);
    if (file === 'paseo' && cmd.startsWith('daemon start')) { if (state.startFailsPaseo) return fail(1, 'boom password=hunter2hunter2'); state.paseo = true; return ok('started'); }
    if (file === 'opencode' && cmd === 'service status') return state.opencode ? ok('http://127.0.0.1:49374\n') : fail(1, 'not running');
    if (file === 'opencode' && cmd === 'service start') { if (state.startFailsOpencode) return fail(1, 'no'); state.opencode = true; return ok(); }
    return undefined;
  });
  return { ...fake, state };
}

const lines: string[] = [];
let clock = 0;
const deps = (exec: RunDeps['exec'], orchestrators: RunDeps['orchestrators'] = () => [], extra: Partial<RunDeps> = {}): RunDeps => ({
  exec, answers: async () => true, sleep: async ms => { clock += ms; }, now: () => clock, log: line => lines.push(line), orchestrators, ...extra,
});
const reloads = (calls: string[]) => calls.filter(c => c.startsWith('paseo agent reload'));
const never = (calls: string[]) => calls.filter(c => /\b(stop|restart)\b|--port|--listen/.test(c));

beforeEach(() => { lines.length = 0; clock = 0; });

describe('the login job', () => {
  test('with Paseo and opencode both up it does nothing: no start, no reload, no stop or restart', async () => {
    const w = world({ paseo: true, opencode: true });
    const outcome = await runAutostart(deps(w.exec, () => [{ team: 't', agentId: 'ag_1' }]));
    expect(outcome).toMatchObject({ ok: true, paseo: 'running', opencode: 'running', reloaded: [] });
    expect(w.calls).toEqual(['paseo daemon status --json', 'opencode service status']);
    expect(lines.join('\n')).toMatch(/nothing was started/);
  });

  test('Paseo down: it starts the daemon, then reopens the live orchestrators', async () => {
    const w = world({ paseo: false, opencode: true });
    const outcome = await runAutostart(deps(w.exec, () => [{ team: 't1', agentId: 'ag_1' }, { team: 't2', agentId: 'ag_2' }]));
    expect(outcome).toMatchObject({ ok: true, paseo: 'started', opencode: 'running', reloaded: ['ag_1', 'ag_2'] });
    expect(w.calls.find(c => c.startsWith('paseo daemon start'))).toMatch(/--timeout \d+$/);
    expect(reloads(w.calls)).toEqual(['paseo agent reload ag_1', 'paseo agent reload ag_2']);
    expect(w.calls.indexOf('paseo agent reload ag_1')).toBeGreaterThan(w.calls.findIndex(c => c.startsWith('paseo daemon start')));
    expect(never(w.calls)).toEqual([]);
  });

  test('opencode down: it runs `opencode service start` only, waits for it to answer, then reopens', async () => {
    const w = world({ paseo: true, opencode: false });
    const outcome = await runAutostart(deps(w.exec, () => [{ team: 't', agentId: 'ag_1' }]));
    expect(outcome).toMatchObject({ ok: true, paseo: 'running', opencode: 'started', reloaded: ['ag_1'] });
    expect(w.calls).toContain('opencode service start');
    expect(w.calls.filter(c => c.startsWith('paseo daemon start'))).toEqual([]);
    expect(never(w.calls)).toEqual([]);
  });

  test('an opencode server that is listed but does not answer is left alone, never restarted', async () => {
    const w = world({ paseo: true, opencode: true });
    await runAutostart(deps(w.exec, () => [], { answers: async () => false }));
    expect(w.calls).toEqual(['paseo daemon status --json', 'opencode service status']);
    expect(lines.join('\n')).toMatch(/does not answer; left alone, never restarted/);
  });

  test('a status that cannot be read (timeout, no opencode) is not a reason to start anything', async () => {
    const calls: string[] = [];
    const exec: RunDeps['exec'] = async (file, args) => {
      calls.push(`${file} ${args.join(' ')}`);
      if (file === 'paseo') return ok(RUNNING);
      return { code: null, stdout: '', stderr: '', timedOut: true };
    };
    const outcome = await runAutostart(deps(exec));
    expect(outcome.opencode).toBe('unknown');
    expect(calls).not.toContain('opencode service start');
    const missing = await runAutostart(deps(async (file) => (file === 'paseo' ? ok(RUNNING) : fail(127, 'ENOENT'))));
    expect(missing.opencode).toBe('unknown');
  });

  test('a daemon that will not start is logged with a bounded wait, redacted, and nothing is reopened', async () => {
    const w = world({ paseo: false, opencode: false, startFailsPaseo: true });
    const outcome = await runAutostart(deps(w.exec, () => [{ team: 't', agentId: 'ag_1' }], { limits: { opencodeUpWaitMs: 3000, pollMs: 1000 } }));
    expect(outcome.ok).toBe(false);
    expect(outcome.paseo).toBe('failed');
    expect(outcome.opencode).toBe('started');
    expect(reloads(w.calls)).toEqual([]);
    expect(lines.join('\n')).toMatch(/Paseo or opencode is not up: no orchestrator is reopened/);
  });

  test('Paseo\'s status unknown (timeout, no binary, unreadable or odd answer) starts nothing and reopens nothing', async () => {
    const answers: Array<() => ReturnType<RunDeps['exec']>> = [
      async () => ({ code: null, stdout: '', stderr: '', timedOut: true }),
      async () => fail(127, 'ENOENT'),
      async () => ok('not json'),
      async () => ok(JSON.stringify({ localDaemon: 'starting' })),
      async () => ok('{}'),
      async () => fail(1, 'boom'),
    ];
    for (const answer of answers) {
      const calls: string[] = [];
      const exec: RunDeps['exec'] = async (file, args) => {
        calls.push(`${file} ${args.join(' ')}`);
        return file === 'paseo' ? answer() : file === 'opencode' && args[1] === 'status' ? ok('http://127.0.0.1:1\n') : ok();
      };
      const outcome = await runAutostart(deps(exec, () => [{ team: 't', agentId: 'ag_1' }]));
      expect(outcome).toMatchObject({ paseo: 'unknown', ok: false, reloaded: [] });
      expect(calls.filter(c => /daemon start|service start|agent reload|stop|restart/.test(c))).toEqual([]);
    }
  });

  test('only an explicit \"stopped\" starts the daemon', async () => {
    const calls: string[] = [];
    let up = false;
    const exec: RunDeps['exec'] = async (file, args) => {
      calls.push(`${file} ${args.join(' ')}`);
      if (file === 'paseo' && args[0] === 'daemon' && args[1] === 'status') return ok(JSON.stringify({ localDaemon: up ? 'running' : 'stopped', pid: null }));
      if (file === 'paseo' && args[1] === 'start') up = true;
      return file === 'opencode' ? ok('http://127.0.0.1:1\n') : ok();
    };
    expect(await runAutostart(deps(exec))).toMatchObject({ paseo: 'started' });
    expect(calls.filter(c => c.startsWith('paseo daemon start'))).toHaveLength(1);
  });

  test('the opencode wait is bounded on the clock even when every probe and answer is slow', async () => {
    let oc = false;
    const exec: RunDeps['exec'] = async (file, args) => {
      if (file === 'paseo') return ok(RUNNING);
      if (args[1] === 'start') { oc = true; return ok(); }
      if (args[1] === 'status') {
        if (!oc) return fail(1, 'not running');
        clock += 15_000; // each status probe uses its whole limit
        return ok('http://127.0.0.1:1\n');
      }
      return ok();
    };
    const outcome = await runAutostart(deps(exec, () => [], { limits: { opencodeUpWaitMs: 30_000, probeMs: 15_000 }, answers: async (_, ms) => { clock += ms; return false; } }));
    expect(outcome.opencode).toBe('failed');
    expect(clock).toBeLessThanOrEqual(30_000 + 15_000 + 3_000 + 1_000);
  });

  test('a status probe in the wait is given no more than the time that is left', async () => {
    const limitsSeen: number[] = [];
    let oc = false;
    const exec: RunDeps['exec'] = async (file, args, o) => {
      if (file === 'paseo') return ok(RUNNING);
      if (args[1] === 'start') { oc = true; return ok(); }
      if (args[1] === 'status' && oc) { limitsSeen.push(o.timeoutMs); clock += 12_000; return fail(1); }
      return fail(1);
    };
    await runAutostart(deps(exec, () => [], { limits: { opencodeUpWaitMs: 20_000, pollMs: 1000, probeMs: 15_000 } }));
    expect(limitsSeen[0]).toBe(15_000);
    expect(limitsSeen[1]).toBeLessThanOrEqual(7_000);
  });

  test('opencode that never comes up: polling ends at its limit', async () => {
    const w = world({ paseo: true, opencode: false, startFailsOpencode: true });
    const outcome = await runAutostart(deps(w.exec, () => [], { limits: { opencodeUpWaitMs: 3000, pollMs: 1000 } }));
    expect(outcome).toMatchObject({ ok: false, opencode: 'failed' });
    expect(w.calls.filter(c => c === 'opencode service status')).toHaveLength(1 + 3);
  });

  test('one orchestrator that cannot be reopened does not stop the others', async () => {
    const w = world({ paseo: false, opencode: true });
    const exec: RunDeps['exec'] = async (file, args, o) => (args.join(' ') === 'agent reload ag_1' ? (w.calls.push('paseo agent reload ag_1'), fail(1, 'Agent not found')) : w.exec(file, args, o));
    const outcome = await runAutostart(deps(exec, () => [{ team: 't1', agentId: 'ag_1' }, { team: 't2', agentId: 'ag_2' }]));
    expect(outcome).toMatchObject({ reloaded: ['ag_2'], reloadFailed: ['ag_1'] });
  });
});

describe('limits', () => {
  test('a status probe may take 30s: a slow login must not look like a daemon in an unknown state', async () => {
    const seen: number[] = [];
    await runAutostart(deps(async (file, args, o) => { if (args[1] === 'status') seen.push(o.timeoutMs); return file === 'paseo' ? ok(RUNNING) : ok('http://127.0.0.1:1\n'); }));
    expect(seen).toEqual([30_000, 30_000]);
  });
});

describe('which teams are reopened', () => {
  test('live teams only, from the new folder and the old state folder, once per orchestrator', () => {
    const home = tmp('autostart-home');
    const state = tmp('autostart-state');
    const env = { AGENT_TEAMS_HOME: home, XDG_STATE_HOME: state };
    writeTeam(join(home, 'teams'), 'live-new', { orchestrator: { sessionId: 's', agentId: 'ag_new', serverId: 'srv', adoptedAt: 'now' } });
    writeTeam(join(home, 'teams'), 'ended', { endedAt: '2026-12-15T00:00:00Z' });
    writeTeam(join(home, 'teams'), 'no-orchestrator', {}, null);
    writeTeam(join(state, 'agent-teams', 'teams'), 'live-old');
    writeTeam(join(state, 'agent-teams', 'teams'), 'live-new', {}, 'ag_stale');
    expect(liveOrchestrators(env).sort((a, b) => a.team.localeCompare(b.team))).toEqual([
      { team: 'live-new', agentId: 'ag_new' },
      { team: 'live-old', agentId: 'ag_live-old' },
    ]);
  });
});

describe('the job end to end, with stub paseo and opencode programs and no real daemon', () => {
  let root: string;
  let server: Server;
  let url: string;
  let env: NodeJS.ProcessEnv;
  const read = (name: string) => (existsSync(join(root, name)) ? readFileSync(join(root, name), 'utf8') : '');

  beforeEach(async () => {
    root = tmp('autostart-run');
    mkdirSync(join(root, 'bin'));
    mkdirSync(join(root, 'state'));
    server = createServer((_, res) => { res.end('ok'); });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    // paseo: `daemon status` reads state/paseo-up; `daemon start` creates it; every call is recorded; stderr carries a secret.
    script(join(root, 'bin', 'paseo'), `echo "paseo $*" >> "${root}/calls"
case "$*" in
  "daemon status --json") if [ -f "${root}/state/paseo-up" ]; then echo '${RUNNING}'; else echo '${STOPPED}'; echo "note, password=hunter2hunter2" >&2; fi ;;
  "daemon start"*) touch "${root}/state/paseo-up"; echo "token tok_secret_123 started" >&2 ;;
  "agent reload"*) exit 0 ;;
  *) echo "unexpected: $*" >&2; exit 9 ;;
esac`);
    script(join(root, 'bin', 'opencode'), `echo "opencode $*" >> "${root}/calls"
case "$*" in
  "service status") if [ -f "${root}/state/oc-up" ]; then echo "${url}"; else exit 1; fi ;;
  "service start") touch "${root}/state/oc-up" ;;
  *) echo "unexpected: $*" >&2; exit 9 ;;
esac`);
    writeTeam(join(root, 'home', 'teams'), 'live', {}, 'ag_live');
    writeTeam(join(root, 'home', 'teams'), 'ended', { endedAt: 'x' }, 'ag_ended');
    env = { PATH: '/usr/bin:/bin', AGENT_TEAMS_HOME: join(root, 'home'), XDG_STATE_HOME: join(root, 'xdg'), AGENT_TEAMS_PASEO_BIN: join(root, 'bin', 'paseo'), AGENT_TEAMS_OPENCODE_BIN: join(root, 'bin', 'opencode') };
  });
  afterEach(() => new Promise<void>(resolve => server.close(() => resolve())));

  const run = () => runAutostartCommand('run', {}, { env, bundle: '/x', sleep: async () => {} });

  test('both down: starts both, reopens the live team only, logs without secrets', async () => {
    expect((await run()).code).toBe(0);
    const calls = read('calls').trim().split('\n');
    expect(calls.filter(c => /daemon start|service start/.test(c))).toEqual([expect.stringMatching(/^paseo daemon start --timeout \d+$/), 'opencode service start']);
    expect(calls.filter(c => c.startsWith('paseo agent reload'))).toEqual(['paseo agent reload ag_live']);
    expect(calls.filter(c => /\b(stop|restart)\b/.test(c))).toEqual([]);
    const log = readFileSync(join(root, 'home', 'logs', 'autostart.log'), 'utf8');
    expect(log).toMatch(/orchestrator ag_live reopened/);
    expect(log).not.toMatch(/hunter2hunter2|tok_secret_123/);
    expect(lastRun(join(root, 'home', 'logs', 'autostart.log'))).toMatchObject({ result: 'ok', summary: 'paseo started, opencode started, 1 orchestrator(s) reopened' });
  });

  test('run again, with both up: a no-op that only looks', async () => {
    await run();
    writeFileSync(join(root, 'calls'), '');
    expect((await run()).code).toBe(0);
    expect(read('calls').trim().split('\n')).toEqual(['paseo daemon status --json', 'opencode service status']);
    expect(lastRun(join(root, 'home', 'logs', 'autostart.log'))?.summary).toBe('paseo running, opencode running, nothing started');
  });

  test('both already up from the start: nothing is started or reopened', async () => {
    writeFileSync(join(root, 'state', 'paseo-up'), '');
    writeFileSync(join(root, 'state', 'oc-up'), '');
    expect((await run()).code).toBe(0);
    expect(read('calls').trim().split('\n')).toEqual(['paseo daemon status --json', 'opencode service status']);
  });
});

describe('runCommand', () => {
  test('kills a program that outlives its limit and says so', async () => {
    const started = Date.now();
    const result = await runCommand('sleep', ['30'], { timeoutMs: 150 });
    expect(result.timedOut).toBe(true);
    expect(Date.now() - started).toBeLessThan(5000);
  });

  test('a program that is not there is exit 127, not a throw', async () => {
    expect(await runCommand('/nonexistent/agent-teams-test', [], { timeoutMs: 1000 })).toMatchObject({ code: 127, timedOut: false });
  });

  test('keeps the whole of an answer a few hundred KB long (paseo ls -a --json with a few hundred agents)', async () => {
    const result = await runCommand('sh', ['-c', 'head -c 400000 /dev/zero | tr "\\0" x'], { timeoutMs: 10_000 });
    expect(result.stdout.length).toBe(400_000);
  });

  test('returns output and the exit code', async () => {
    expect(await runCommand('sh', ['-c', 'echo hi; echo oops >&2; exit 3'], { timeoutMs: 5000 })).toEqual({ code: 3, stdout: 'hi\n', stderr: 'oops\n', timedOut: false });
  });
});
