// The hung-member census (G11, slice S-A): what runs under a worktree is read from `ps` and `lsof` output (a table here, never a real
// process), a turn that has run 30 minutes with no change is told once per episode, and nothing is ever stopped.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { blocker, census, duration, HungWatch, hungLine, parseEtime, parseLsof, parsePs, type Run } from '../../server/team/census';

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

  test('ps or lsof that cannot run gives no census, and the line says so', async () => {
    const found = await census(WT, { sinceSec: 3600, run: async () => { throw new Error('no ps'); } });
    expect(found).toBeUndefined();
    expect(hungLine('coder-1', 4_000, found)).toContain('could not read the processes');
  });

  test('the member waits on the oldest process with nothing under it', async () => {
    const found = await census(WT, { sinceSec: 2 * 3600 + 11 * 60, run: table });
    expect(blocker(found!)).toMatchObject({ pid: 203 });
    expect(blocker({ processes: [] })).toBeUndefined();
  });
});

describe('the line', () => {
  test('says how long the turn ran, what it waits on, its CPU, and that nothing was stopped', async () => {
    const found = await census(WT, { sinceSec: 2 * 3600 + 11 * 60, run: table });
    const line = hungLine('coder-1', 7_800, found);
    expect(line).toContain('coder-1 has been in one turn for 2 h 10 min with no change');
    expect(line).toContain('waiting on');
    expect(line).toContain('pid 203');
    expect(line).toContain('0.0 % CPU');
    expect(line).toContain('and 3 more under its worktree');
    expect(line).toContain('nothing was stopped');
  });

  test('a program is named by its script: node vitest.mjs is vitest', async () => {
    const line = hungLine('c', 4000, { processes: [{ pid: 9, ppid: 1, ageSec: 3000, cpuPercent: 0, cpuSec: 1, command: 'node /wt/node_modules/.bin/vitest.mjs run' }] });
    expect(line).toContain('waiting on vitest (pid 9, running 50 min');
  });

  test('nothing under the worktree says the member may be thinking', () => {
    expect(hungLine('c', 2400, { processes: [] })).toContain('nothing runs under its worktree, so it may be thinking');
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
  let clock: number;
  let told: string[];
  let pids: number[];
  const watch = (extra: Partial<ConstructorParameters<typeof HungWatch>[0]> = {}) => new HungWatch({
    now: () => clock,
    census: async () => ({ processes: pids.map(pid => ({ pid, ppid: 1, ageSec: 3000, cpuPercent: 0, cpuSec: 1, command: 'vitest' })) }),
    tell: async (_who, line) => { told.push(line); },
    ...extra,
  });
  const who = { label: 'coder-1', teamId: 't', agentId: 'a1', worktree: WT };
  const START = 1_000_000_000_000;

  const reset = () => { clock = START; told = []; pids = [41]; };

  test('under 30 minutes: nothing is read and nothing told; at 30 minutes it is told once, and not again every sweep', async () => {
    reset();
    let reads = 0;
    const w = watch({ census: async () => { reads++; return { processes: [] }; } });
    clock = START + 29 * MIN;
    expect(await w.check(who, { running: true, turnStartedAt: START })).toBe('none');
    expect(reads).toBe(0);
    clock = START + 31 * MIN;
    expect(await w.check(who, { running: true, turnStartedAt: START })).toBe('told');
    clock = START + 32 * MIN;
    expect(await w.check(who, { running: true, turnStartedAt: START })).toBe('quiet');
    expect(told).toHaveLength(1);
  });

  test('told again when it waits on another process, or after two hours; a new turn or an idle member ends the episode', async () => {
    reset();
    const w = watch();
    clock = START + 31 * MIN;
    await w.check(who, { running: true, turnStartedAt: START });
    pids = [77];
    clock += MIN;
    expect(await w.check(who, { running: true, turnStartedAt: START })).toBe('told');
    clock += MIN;
    expect(await w.check(who, { running: true, turnStartedAt: START })).toBe('quiet');
    clock += 2 * 3600_000;
    expect(await w.check(who, { running: true, turnStartedAt: START })).toBe('told');
    expect(told).toHaveLength(3);
    expect(await w.check(who, { running: false, turnStartedAt: START })).toBe('none');
    expect(await w.check(who, { running: true, turnStartedAt: START })).toBe('told');
    expect(await w.check(who, { running: true, turnStartedAt: clock - 5 * MIN })).toBe('none');
  });

  test('members are told apart, and a forgotten member starts over', async () => {
    reset();
    const w = watch();
    clock = START + 40 * MIN;
    await w.check(who, { running: true, turnStartedAt: START });
    await w.check({ ...who, label: 'coder-2', agentId: 'a2' }, { running: true, turnStartedAt: START });
    expect(told).toHaveLength(2);
    w.forget('t', 'coder-1');
    expect(await w.check(who, { running: true, turnStartedAt: START })).toBe('told');
  });

  test('it only reads and tells: nothing in the census or the health check can stop a process or an agent', () => {
    const source = readFileSync(join(__dirname, '../../server/team/census.ts'), 'utf8').replace(/\/\/.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, '');
    expect(source).not.toMatch(/process\.kill|\bkill\b|SIGTERM|SIGKILL|\.close\(|archive|reload|replaceNow/i);
    expect(source).toMatch(/execFile\(file, args/);
  });
});
