// G11 S3: the job writes the load, the busiest processes and the opencode server's state next to a failure it cannot explain.
import { beforeEach, describe, expect, test } from 'vitest';
import { runAutostartCommand } from '../../server/autostart/command';
import { busiest, collectEvidence, reduceSample } from '../../server/autostart/evidence';
import { runAutostart, type RunDeps } from '../../server/autostart/run';
import { fail, fakeExec, ok, tmp } from './helpers';
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const PS = ['    1  0.1  3-02:11:09 /sbin/launchd', '  412 91.5     12:03 /usr/local/bin/node', '  777 12.0  01:00:00 /Applications/Foo.app/Contents/MacOS/Foo', ' 5001  0.0     00:10 -zsh', '  900 55.2     02:00 vitest', '  901  3.3     02:00 /usr/bin/git', ''].join('\n');
const IDLE_SAMPLE = `Analysis of sampling opencode (pid 4242) every 1 millisecond\nCall graph:\n    900 Thread_1\n      900 start\n\nTotal number in stack (recursive counted multiple, when >=5):\n\nSort by top of stack, same collapsed (when >= 5):\n        kevent64  (in libsystem_kernel.dylib)        970\n        __psynch_cvwait  (in libsystem_kernel.dylib)        20\n        mach_msg2_trap  (in libsystem_kernel.dylib)        10\n\nBinary Images:\n`;
const BUSY_SAMPLE = IDLE_SAMPLE.replace('kevent64  (in libsystem_kernel.dylib)        970', 'v8::internal::Heap::CollectGarbage  (in node)        970');

const calls = (list: string[], name: string) => list.filter(c => c.startsWith(`${name} `));
const world = (sample = IDLE_SAMPLE, owners = '4242\n') => fakeExec((file, args) => {
  if (file === 'ps') return ok(PS);
  if (file === 'lsof') return ok(owners);
  if (file === 'sample') { if (args.includes('-file')) writeFileSync(args[args.indexOf('-file') + 1], sample); return ok('Sampling process 4242 for 1 seconds\n'); }
  return undefined;
});
const deps = (exec: RunDeps['exec']) => ({ exec, loadavg: () => [8.5, 4.25, 2], cpuCount: () => 8, platform: 'darwin' as const });

describe('the parts', () => {
  test('the five busiest processes, by CPU, with names without their folders', () => {
    expect(busiest(PS)).toEqual(['node (pid 412, 91.5 % cpu, up 12:03)', 'vitest (pid 900, 55.2 % cpu, up 02:00)', 'Foo (pid 777, 12 % cpu, up 01:00:00)', 'git (pid 901, 3.3 % cpu, up 02:00)', 'launchd (pid 1, 0.1 % cpu, up 3-02:11:09)']);
    expect(busiest('nonsense\n')).toEqual([]);
  });

  test('a sample reduces to its most frequent top frame over all threads, and says it is a wait or running code, not that the server is idle', () => {
    expect(reduceSample(IDLE_SAMPLE)).toBe('most sampled frame kevent64 (a wait): 97 %');
    expect(reduceSample(BUSY_SAMPLE)).toBe('most sampled frame v8::internal::Heap::CollectGarbage (running code): 97 %');
    expect(reduceSample('no report')).toBeUndefined();
  });
});

describe('what sample leaves behind', () => {
  const leftovers = () => readdirSync(tmpdir()).filter(name => name.startsWith('agent-teams-sample-'));

  test('its report goes to a folder of its own, which is gone again after a good run, a failed one and a throw', async () => {
    const before = leftovers().length;
    await collectEvidence(deps(world().exec), { url: 'http://127.0.0.1:49374' });
    await collectEvidence(deps(fakeExec((file, args) => (file === 'sample' ? (args.includes('-file') && writeFileSync(args[args.indexOf('-file') + 1], IDLE_SAMPLE), fail(1)) : file === 'lsof' ? ok('4242\n') : undefined)).exec), { url: 'http://127.0.0.1:49374' });
    await collectEvidence(deps(fakeExec((file, args) => { if (file === 'sample') { if (args.includes('-file')) writeFileSync(args[args.indexOf('-file') + 1], IDLE_SAMPLE); throw new Error('boom'); } return file === 'lsof' ? ok('4242\n') : undefined; }).exec), { url: 'http://127.0.0.1:49374' });
    expect(leftovers()).toHaveLength(before);
  });

  test('the raw report is not in the log lines', async () => {
    const lines = await collectEvidence(deps(world().exec), { url: 'http://127.0.0.1:49374' });
    expect(lines.join('\n')).not.toMatch(/Call graph|Binary Images|Sort by top of stack/);
  });
});

describe('collectEvidence', () => {
  test('load, busiest processes and the server: sampled once for one second, nothing signalled', async () => {
    const w = world();
    const lines = await collectEvidence(deps(w.exec), { url: 'http://127.0.0.1:49374' });
    expect(lines[0]).toBe('evidence: load average 8.50 4.25 2.00 on 8 cpu(s)');
    expect(lines[1]).toContain('busiest processes: node (pid 412');
    expect(lines[2]).toBe('evidence: opencode server (pid 4242, port 49374): most sampled frame kevent64 (a wait): 97 %');
    expect(w.calls).toEqual(['ps -Ao pid=,pcpu=,etime=,comm=', 'lsof -nP -iTCP:49374 -sTCP:LISTEN -t', expect.stringMatching(/^sample 4242 1 -file \/.*agent-teams-sample-.*\/report\.txt$/)]);
    expect(w.calls.join('\n')).not.toMatch(/\/tmp\/opencode/);
    expect(w.calls.join('\n')).not.toMatch(/\bkill\b|-STOP|-TERM/);
  });

  test('without a server address nothing is sampled; where there is no sample command or the port has two owners, it says so', async () => {
    const w = world();
    expect(await collectEvidence(deps(w.exec))).toHaveLength(2);
    expect(calls(w.calls, 'sample')).toEqual([]);
    const two = world(IDLE_SAMPLE, '1\n2\n');
    expect((await collectEvidence(deps(two.exec), { url: 'http://127.0.0.1:49374' })).at(-1)).toContain('more than one process listens');
    expect(calls(two.calls, 'sample')).toEqual([]);
    const linux = world();
    await collectEvidence({ ...deps(linux.exec), platform: 'linux' }, { url: 'http://127.0.0.1:49374' });
    expect(calls(linux.calls, 'lsof')).toEqual([]);
  });

  test('a failing command leaves its part out and a throw is one line, never an exception', async () => {
    const down = fakeExec((file) => (file === 'ps' ? fail(1) : file === 'sample' ? fail(1) : undefined));
    const lines = await collectEvidence(deps(down.exec), { url: 'http://127.0.0.1:49374' });
    expect(lines.filter(l => l.includes('busiest'))).toEqual([]);
    expect(lines.at(-1)).toMatch(/no process listens|could not be sampled/);
    const broken = await collectEvidence({ exec: async () => { throw new Error('spawn exploded'); } }, {});
    expect(broken.at(-1)).toBe('evidence: could not be collected (spawn exploded)');
  });
});

describe('the job writes it next to the failures it cannot explain, and only then', () => {
  let logged: string[];
  let clock: number;
  beforeEach(() => { logged = []; clock = 0; });
  const run = (exec: RunDeps['exec'], extra: Partial<RunDeps> = {}) => runAutostart({
    exec, answers: async () => true, sleep: async ms => { clock += ms; }, now: () => clock, log: line => logged.push(line), orchestrators: () => [],
    evidence: async target => [`evidence: for ${target.url ?? 'the machine'}`], ...extra,
  });
  const paseoUp = '{"localDaemon":"running","pid":1,"listen":"127.0.0.1:6767"}';

  test('paseo unknown: one evidence line set, no server address', async () => {
    const w = fakeExec((file, args) => (file === 'paseo' ? fail(1, 'weird') : file === 'opencode' ? ok('http://127.0.0.1:49374\n') : undefined));
    await run(w.exec);
    expect(logged.filter(l => l.startsWith('evidence:'))).toContain('evidence: for the machine');
  });

  test('opencode listed but slow to answer: the evidence names its address, before anything is restarted', async () => {
    const w = fakeExec((file, args) => (file === 'paseo' ? ok(paseoUp) : file === 'opencode' ? ok('http://127.0.0.1:49374\n') : undefined));
    let tries = 0;
    await run(w.exec, { answers: async () => ++tries > 2, alwaysOn: () => [{ team: 't', agentId: 'a', folder: '/x' }] });
    expect(logged).toContain('evidence: for http://127.0.0.1:49374');
    expect(logged.findIndex(l => l.startsWith('evidence:'))).toBeLessThan(logged.findIndex(l => l.includes('slow to answer but up')));
  });

  test('a server that answers again while the evidence is collected is not restarted', async () => {
    const w = fakeExec((file, args) => (file === 'paseo' ? ok(paseoUp) : file === 'opencode' ? ok('http://127.0.0.1:49374\n') : undefined));
    let answered = 0;
    let evidenceDone = false;
    await run(w.exec, {
      alwaysOn: () => [{ team: 't', agentId: 'a', folder: '/x' }],
      answers: async () => { answered++; return evidenceDone; },
      evidence: async () => { evidenceDone = true; return ['evidence: slow']; },
    });
    expect(w.calls.filter(c => c.includes('service restart'))).toEqual([]);
    expect(logged.some(l => l.includes('answered again while the evidence was collected; left alone, not restarted'))).toBe(true);
    expect(answered).toBeGreaterThan(3);
  });

  test('a server that still does not answer after the evidence is restarted, as before', async () => {
    const w = fakeExec((file, args) => (file === 'paseo' ? ok(paseoUp) : file === 'opencode' ? ok('http://127.0.0.1:49374\n') : undefined));
    await run(w.exec, { alwaysOn: () => [{ team: 't', agentId: 'a', folder: '/x' }], answers: async () => false });
    expect(w.calls.filter(c => c.includes('service restart'))).toHaveLength(1);
  });

  test('a healthy run writes none, and a collector that throws does not fail the job', async () => {
    const w = fakeExec((file, args) => (file === 'paseo' ? ok(paseoUp) : file === 'opencode' ? ok('http://127.0.0.1:49374\n') : undefined));
    await run(w.exec);
    expect(logged.filter(l => l.startsWith('evidence:'))).toEqual([]);
    const weird = fakeExec((file) => (file === 'paseo' ? fail(1) : undefined));
    const outcome = await run(weird.exec, { evidence: async () => { throw new Error('nope'); } });
    expect(outcome.paseo).toBe('unknown');
    expect(logged.at(-1)).toMatch(/^run done failed/);
  });

  test('the real command collects it through the same exec, and the log line is redacted like every other', async () => {
    const dir = tmp('evidence');
    const w = fakeExec((file, args) => (file === 'paseo' ? fail(1, 'weird') : file === 'ps' ? ok(' 9 1.0 00:01 sleep\n') : file === 'opencode' ? ok('http://127.0.0.1:49374\n') : undefined));
    await runAutostartCommand('run', {}, { env: { ...process.env, AGENT_TEAMS_HOME: dir, AGENT_TEAMS_PASEO_BIN: 'paseo', AGENT_TEAMS_OPENCODE_BIN: 'opencode' }, bundle: '/x/agent-teams.mjs', exec: w.exec, answers: async () => true, sleep: async () => {} });
    expect(calls(w.calls, 'ps')).toHaveLength(1);
    expect(readFileSync(join(dir, 'logs', 'autostart.log'), 'utf8')).toContain('evidence: load average');
  });
});
