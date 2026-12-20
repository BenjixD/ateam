// The hung-member census (G11, slice S-A): what runs under a worktree is read from `ps` and `lsof` output (a table here, never a real
// process), a turn that has run 30 minutes with no change is told once per episode, and nothing is ever stopped.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { blocker, census, duration, HungWatch, hungLine, parseEtime, parseLsof, parsePs, programOf, type Run } from '../../server/team/census';

const WT = '/wt/coder-1';
const PS = [
  '  100     1   1-02:00:00   0.5   0:40.10 /Users/x/.opencode/bin/opencode --pane',
  '  101   100      2:15:00   0.0   0:03.00 npx @modelcontextprotocol/server-slack',
  '  200   100      2:10:04   0.0   0:03.21 /bin/zsh -c cd /wt/coder-1 && npm test',
  '  201   200      2:10:03   0.0   0:02.00 npm test',
  '  202   201      2:10:02   0.0   0:01.50 node /wt/coder-1/node_modules/.bin/vitest.mjs run test/a.test.ts',
  '  203   202      2:10:00   0.0   0:00.30 node (vitest 1)',
  '  300     1         5:00  12.5   0:40.00 /usr/bin/vim /wt/other/file',
  '  400   100         0:03   1.0   0:00.02 ps -axo pid=,ppid=,etime=,%cpu=,time=,command=',
].join('\n');
const LSOF = ['p100', 'n/wt/coder-1', 'p101', 'n/', 'p200', 'n/wt/coder-1', 'p300', 'n/wt/other', 'p400', 'n/wt/coder-1', ''].join('\n');
const table: Run = async file => (file === 'ps' ? PS : LSOF);

describe('reading ps and lsof', () => {
  test('elapsed and CPU times', () => {
    expect(parseEtime('1-02:03:04')).toBe(93_784);
    expect(parseEtime('2:10:04')).toBe(7_804);
    expect(parseEtime('05:00')).toBe(300);
    expect(parseEtime('0:40.10')).toBeCloseTo(40.1);
  });

  test('a ps table and an lsof listing', () => {
    expect(parsePs(PS)).toHaveLength(8);
    expect(parsePs(PS)[4]).toMatchObject({ pid: 202, ppid: 201, ageSec: 7_802, cpuPercent: 0, command: 'node /wt/coder-1/node_modules/.bin/vitest.mjs run test/a.test.ts' });
    expect(parseLsof(LSOF).get(200)).toBe('/wt/coder-1');
    expect(parseLsof('garbage\n').size).toBe(0);
  });
});

describe('what runs under a worktree', () => {
  test('the processes whose directory is in it and everything under them; not the harness, not another worktree, not the census itself', async () => {
    const found = await census(WT, { sinceSec: 3 * 3600, run: table });
    expect(found!.processes.map(p => p.pid).sort()).toEqual([101, 200, 201, 202, 203]);
  });

  test('a process that started before the turn (an MCP server the harness began) is not what the turn waits on', async () => {
    const found = await census(WT, { sinceSec: 2 * 3600 + 11 * 60, run: table });
    expect(found!.processes.map(p => p.pid).sort()).toEqual([200, 201, 202, 203]);
    const short = await census(WT, { sinceSec: 3600, run: table });
    expect(short!.processes).toEqual([]);
  });

  test('ps or lsof that cannot run gives no census', async () => {
    expect(await census(WT, { sinceSec: 3600, run: async () => { throw new Error('no ps'); } })).toBeUndefined();
  });

  test('the member waits on the oldest process with nothing under it', async () => {
    const found = await census(WT, { sinceSec: 2 * 3600 + 11 * 60, run: table });
    expect(blocker(found!)).toMatchObject({ pid: 203 });
    expect(blocker({ processes: [] })).toBeUndefined();
  });
});

describe('the line', () => {
  test('says how long the turn ran, the oldest process under the worktree and its CPU, that it is only a candidate, and that nothing was stopped', async () => {
    const found = await census(WT, { sinceSec: 2 * 3600 + 11 * 60, run: table });
    const line = hungLine('coder-1', 7_800, found);
    expect(line).toContain('coder-1 has been in one turn for 2 h 10 min with no change');
    expect(line).toContain('The oldest process under its worktree is');
    expect(line).not.toContain('waiting on');
    expect(line).toContain('pid 203');
    expect(line).toContain('0.0 % CPU');
    expect(line).toContain('with 3 more');
    expect(line).toContain('nothing was stopped');
  });

  test('a process is named by its executable\'s basename and nothing else of its command line: not a script, a tool name or any argument', () => {
    expect(programOf('node /wt/node_modules/.bin/vitest.mjs run test/a.test.ts')).toBe('node');
    expect(programOf('/usr/bin/curl -H Authorization:Bearer-SECRET9 https://x.example/?key=SECRET9')).toBe('curl');
    expect(programOf('node SECRET9.js')).toBe('node');
    expect(programOf('node --require SECRET9.mjs tool.mjs')).toBe('node');
    expect(programOf('npx vitest run --token=SECRET9.ts')).toBe('npx');
    expect(programOf('python3 -c SECRET9')).toBe('python3');
    expect(programOf('gh pr checks 12 --watch')).toBe('gh');
    expect(programOf('')).toBe('a process');
  });

  test('no argument of a command reaches the line: not a token, a URL or a path', () => {
    const secrets = { processes: [{ pid: 9, ppid: 1, ageSec: 3000, cpuPercent: 0, cpuSec: 1, command: 'curl -H "Authorization: Bearer SECRET9" https://example.com/x?key=SECRET9 --data @/Users/me/private.txt' }] };
    const line = hungLine('c', 4000, secrets);
    expect(line).toContain('curl (pid 9');
    expect(line).not.toMatch(/SECRET9|Bearer|example\.com|private\.txt|Users/);
    const script = hungLine('c', 4000, { processes: [{ pid: 8, ppid: 1, ageSec: 3000, cpuPercent: 0, cpuSec: 1, command: 'node --require SECRET9.js /Users/me/key-SECRET9.mjs SECRET9.ts' }] });
    expect(script).toContain('node (pid 8');
    expect(script).not.toMatch(/SECRET9|Users|\.mjs|\.js\b/);
  });

  test('no census, or nothing under the worktree: the line is only the head', () => {
    expect(hungLine('c', 2400, { processes: [] })).toBe('c has been in one turn for 40 min with no change.');
    expect(hungLine('c', 2400, undefined)).toBe('c has been in one turn for 40 min with no change.');
  });

  test('durations', () => {
    expect(duration(40)).toBe('1 min');
    expect(duration(2_700)).toBe('45 min');
    expect(duration(7_800)).toBe('2 h 10 min');
    expect(duration(7_200)).toBe('2 h');
  });
});

describe('when it is told', () => {
  const MIN = 60_000;
  const START = 1_000_000_000_000;
  let clock: number;
  let told: string[];
  let logs: string[];
  let pids: number[];
  const watch = (extra: Partial<ConstructorParameters<typeof HungWatch>[0]> = {}) => new HungWatch({
    now: () => clock,
    census: async () => ({ processes: pids.map(pid => ({ pid, ppid: 1, ageSec: 3000, cpuPercent: 0, cpuSec: 1, command: 'vitest' })) }),
    tell: async (_who, line) => { told.push(line); },
    log: message => logs.push(message),
    ...extra,
  });
  const who = { label: 'coder-1', teamId: 't', agentId: 'a1', worktree: WT };
  const running = (turnStartedAt = START, agentId = 'a1') => ({ agentId, running: true, turnStartedAt });
  const same = (turnStartedAt = START) => async () => running(turnStartedAt);
  const reset = () => { clock = START; told = []; logs = []; pids = [41]; };

  test('under 30 minutes: nothing is read and nothing told; at 30 minutes it is told once for the turn, however many sweeps follow', async () => {
    reset();
    let reads = 0;
    const w = watch({ census: async () => { reads++; return { processes: [{ pid: 4, ppid: 1, ageSec: 60, cpuPercent: 0, cpuSec: 0, command: 'vitest' }] }; } });
    clock = START + 29 * MIN;
    expect(await w.check(who, running(), same())).toBe('none');
    expect(reads).toBe(0);
    clock = START + 31 * MIN;
    expect(await w.check(who, running(), same())).toBe('told');
    for (const later of [32 * MIN, 70 * MIN, 3 * 3600_000]) {
      clock = START + later;
      pids = [77];
      expect(await w.check(who, running(), same())).toBe('quiet');
    }
    expect(told).toHaveLength(1);
    expect(reads).toBe(1);
  });

  test('two checks of one turn that overlap tell it once: the turn is claimed before anything is awaited', async () => {
    reset();
    clock = START + 40 * MIN;
    let release: () => void = () => {};
    const gate = new Promise<void>(resolve => { release = resolve; });
    const w = watch({ census: async () => { await gate; return { processes: [{ pid: 4, ppid: 1, ageSec: 60, cpuPercent: 0, cpuSec: 0, command: 'vitest' }] }; } });
    const results = [w.check(who, running(), same()), w.check(who, running(), same()), w.check(who, running(), same())];
    release();
    expect((await Promise.all(results)).sort()).toEqual(['quiet', 'quiet', 'told']);
    expect(told).toHaveLength(1);
  });

  test('overlap during the revalidation too, and an older check that gives up does not clear a newer turn\'s claim', async () => {
    reset();
    clock = START + 40 * MIN;
    let open: () => void = () => {};
    const slow = new Promise<{ agentId: string; running: boolean; turnStartedAt: number }>(resolve => { open = () => resolve(running(clock - MIN)); });
    const w = watch();
    const old = w.check(who, running(), () => slow);
    expect(await w.check(who, running(), same())).toBe('quiet');
    const next = clock - 35 * MIN;
    expect(await w.check(who, running(next), same(next))).toBe('told');
    open();
    expect(await old).toBe('none');
    expect(await w.check(who, running(next), same(next))).toBe('quiet');
    expect(told).toHaveLength(1);
  });

  test('a census that throws does not keep the turn: the next sweep tries again', async () => {
    reset();
    clock = START + 40 * MIN;
    let fail = true;
    const w = watch({ census: async () => { if (fail) throw new Error('boom'); return { processes: [{ pid: 4, ppid: 1, ageSec: 60, cpuPercent: 0, cpuSec: 0, command: 'vitest' }] }; } });
    await expect(w.check(who, running(), same())).rejects.toThrow('boom');
    fail = false;
    expect(await w.check(who, running(), same())).toBe('told');
  });

  test('a stale alert is not sent: the agent moved to a fresh turn, stopped running, or was replaced while the census was read', async () => {
    reset();
    clock = START + 40 * MIN;
    for (const latest of [running(clock - MIN), { ...running(), running: false }, running(START, 'a-new')]) {
      const w = watch();
      expect(await w.check(who, running(), async () => latest)).toBe('none');
    }
    expect(told).toEqual([]);
    const w = watch();
    expect(await w.check(who, running(), same())).toBe('told');
  });

  test('the turn is checked after the census, not before: a census that takes long cannot publish an old turn', async () => {
    reset();
    clock = START + 40 * MIN;
    let state = running();
    const w = watch({ census: async () => { state = running(clock); return { processes: [{ pid: 4, ppid: 1, ageSec: 60, cpuPercent: 0, cpuSec: 0, command: 'vitest' }] }; } });
    expect(await w.check(who, running(), async () => state)).toBe('none');
    expect(told).toEqual([]);
  });

  test('nothing under the worktree, or ps unreadable, is logged and not told: a long model call is not a hung process', async () => {
    reset();
    clock = START + 40 * MIN;
    pids = [];
    expect(await watch().check(who, running(), same())).toBe('quiet');
    expect(await watch({ census: async () => undefined }).check(who, running(), same())).toBe('quiet');
    expect(told).toEqual([]);
    expect(logs.join('\n')).toContain('nothing to tell');
  });

  test('a reported turn stays reported while the member waits on a permission or idles, and is told again only when a new turn starts', async () => {
    reset();
    const w = watch();
    clock = START + 40 * MIN;
    expect(await w.check(who, running(), same())).toBe('told');
    expect(await w.check(who, { running: false, turnStartedAt: START }, same())).toBe('none');
    expect(await w.check(who, running(), same())).toBe('quiet');
    expect(told).toHaveLength(1);
    const next = clock - 35 * MIN;
    expect(await w.check(who, running(next), same(next))).toBe('told');
    expect(told).toHaveLength(2);
  });

  test('a new turn starts over; members are told apart', async () => {
    reset();
    const w = watch();
    clock = START + 40 * MIN;
    await w.check(who, running(), same());
    await w.check({ ...who, label: 'coder-2', agentId: 'a2' }, running(START, 'a2'), async () => running(START, 'a2'));
    expect(told).toHaveLength(2);
    clock += 50 * MIN;
    const next = clock - 40 * MIN;
    expect(await w.check(who, running(next), same(next))).toBe('told');
    w.forget('t', 'coder-1');
    expect(await w.check(who, running(next), same(next))).toBe('told');
  });

  test('it only reads and tells: nothing in the census can stop a process or an agent', () => {
    const source = readFileSync(join(__dirname, '../../server/team/census.ts'), 'utf8').replace(/\/\/.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, '');
    expect(source).not.toMatch(/process\.kill|\bkill\b|SIGTERM|SIGKILL|\.close\(|archive|reload|replaceNow/i);
    expect(source).toMatch(/execFile\(file, args/);
  });
});
