// G8: at most 2 full test runs at once on the machine (scripts/full-run-lock.mjs, the globalSetup of the plugin and tui suites).
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { acquire, holders, isFullRun, startedAt } from '../../../../scripts/full-run-lock.mjs';
import { acquire as enqueue, queue } from '../../../../scripts/run-queue.mjs';

const SCRIPT = fileURLToPath(new URL('../../../../scripts/full-run-lock.mjs', import.meta.url));
let dir: string;
let clock: number;
let written: string[];

const deps = (pid: number, extra: Record<string, unknown> = {}) => ({
  pid, alive: () => true, startedAt: (p: number) => `started-${p}`, now: () => clock, write: (t: string) => { written.push(t); },
  sleep: async (ms: number) => { clock += ms; }, ...extra,
});
const take = (pid: number, extra: Record<string, unknown> = {}) => acquire({ dir, slots: 2, waitSeconds: 0, noExitHook: true, cwd: `/wt/p${pid}`, deps: deps(pid), ...extra } as never);
const files = () => readdirSync(dir).filter(f => f.endsWith('.json')).sort();
const pids = () => files().map(f => JSON.parse(readFileSync(join(dir, f), 'utf8')).pid);
const plant = (name: string, ticket: object) => writeFileSync(join(dir, name), JSON.stringify(ticket));

beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'agent-teams-lock-')); clock = Date.parse('2026-12-18T10:00:00.000Z'); written = []; });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('which runs are full', () => {
  test.each([
    [[], true], [['run'], true], [['run', '--maxWorkers=2'], true], [['run', '--maxWorkers', '2'], true], [['run', '-t', 'a name'], true], [['run', '--reporter=dot'], true],
  ])('%j is a full run: %s', (args, full) => expect(isFullRun(args as string[])).toBe(full));
  test.each([
    [['run', 'test/a.test.ts']], [['run', '--maxWorkers=2', 'test/a.test.ts']], [['run', '--maxWorkers', '2', 'test/a.test.ts']], [['run', 'test/team']],
    [['run', '--changed']], [['run', '--related', 'x.ts']], [['run', '--shard=1/2']], [['watch']], [['run', '--watch']], [['related', 'x.ts']],
  ])('%j runs selected files, so it is not limited', args => expect(isFullRun(args)).toBe(false));
});

describe('the places', () => {
  test('two runs take a place each, a third is refused at once and the message says who is ahead, its place in the queue, and what to do', async () => {
    await take(101);
    await take(102);
    expect(files()).toHaveLength(2);
    await expect(take(103)).rejects.toThrow(/2 full test runs are already going[\s\S]*#1 in the queue[\s\S]*pid 101[\s\S]*\/wt\/p101[\s\S]*pid 102[\s\S]*\/wt\/p102[\s\S]*AGENT_TEAMS_TEST_WAIT=<seconds>[\s\S]*npx vitest run <files>/);
    expect(pids()).toEqual([101, 102]);
  });

  test('a third run waits, says so with its place, and goes when a holder lets go', async () => {
    const release = await take(101);
    await take(102);
    let sleeps = 0;
    await acquire({ dir, slots: 2, waitSeconds: 60, noExitHook: true, cwd: '/wt/p103', deps: deps(103, { sleep: async (ms: number) => { clock += ms; if (++sleeps === 5) release(); } }) });
    expect(written.join('')).toMatch(/you are #1 in the queue[\s\S]*running: pid 101/);
    expect(pids()).toEqual([102, 103]);
    expect(sleeps).toBe(5);
  });

  test('waiting past the limit fails, and withdraws its ticket so it does not hold up the ones behind', async () => {
    await take(101);
    await take(102);
    await expect(acquire({ dir, slots: 2, waitSeconds: 5, noExitHook: true, deps: deps(103) })).rejects.toThrow(/did not come free in 5 s/);
    expect(clock).toBeGreaterThanOrEqual(Date.parse('2026-12-18T10:00:05.000Z'));
    expect(pids()).toEqual([101, 102]);
  });

  test('release gives the place back, and twice is harmless', async () => {
    const one = await take(101);
    await take(102);
    one();
    one();
    expect(pids()).toEqual([102]);
  });

  test('a holder that crashed (its pid is gone) does not hold a place, and its ticket is removed', async () => {
    await take(101);
    await take(102);
    await acquire({ dir, slots: 2, waitSeconds: 0, noExitHook: true, deps: deps(103, { alive: (pid: number) => pid !== 101 }) });
    expect(pids()).toEqual([102, 103]);
  });

  test('a pid that was reused by another process does not hold a place either', async () => {
    await take(101);
    await take(102);
    await acquire({ dir, slots: 2, waitSeconds: 0, noExitHook: true, deps: deps(103, { startedAt: (pid: number) => (pid === 101 ? 'started-much-later' : `started-${pid}`) }) });
    expect(pids()).toEqual([102, 103]);
  });

  test('a ticket that cannot be read is counted for a few seconds, then it is stale', async () => {
    const file = join(dir, '0000000001-aaaaaaaaaaaa.json');
    writeFileSync(file, '{"pid":');
    const { mtimeMs } = statSync(file);
    clock = mtimeMs + 1000;
    await expect(acquire({ dir, slots: 1, waitSeconds: 0, noExitHook: true, deps: deps(103) })).rejects.toThrow(/pid \?/);
    clock = mtimeMs + 10_000;
    await acquire({ dir, slots: 1, waitSeconds: 0, noExitHook: true, deps: deps(103) });
    expect(pids()).toEqual([103]);
  });

  test('0 places turns the limit off, and the number of places and the wait are settings', async () => {
    const release = await acquire({ dir, env: { AGENT_TEAMS_TEST_SLOTS: '0' }, deps: deps(101) });
    release();
    expect(files()).toEqual([]);
    await acquire({ dir, env: { AGENT_TEAMS_TEST_SLOTS: '1', AGENT_TEAMS_TEST_WAIT: '0' }, noExitHook: true, deps: deps(101) });
    await expect(acquire({ dir, env: { AGENT_TEAMS_TEST_SLOTS: '1', AGENT_TEAMS_TEST_WAIT: '0' }, noExitHook: true, deps: deps(102) })).rejects.toThrow(/1 full test runs/);
  });

  test('holders lists the live runs in queue order, running or waiting', async () => {
    await take(101);
    await take(102);
    plant('0000000009-bbbbbbbbbbbb.json', { pid: 104, nonce: 'bbbbbbbbbbbb', seq: 9 });
    plant('0000000005-cccccccccccc.json', { pid: 105, nonce: 'cccccccccccc', seq: 5 });
    expect(holders({ dir, slots: 2, deps: deps(1, { alive: (pid: number) => pid !== 105 }) }).map(h => [h.pid, h.state])).toEqual([[101, 'running'], [102, 'running'], [104, 'waiting']]);
  });
});

describe('first come, first served', () => {
  const yieldNow = () => new Promise<void>(resolve => setImmediate(resolve));
  const waiter = (pid: number, order: number[], slots: number, releases: Map<number, () => void>) => {
    const sleep = async (ms: number) => { clock += ms; await yieldNow(); };
    return enqueue({ dir, slots, waitSeconds: 600, noExitHook: true, cwd: `/wt/p${pid}`, deps: deps(pid, { sleep }) }).then(release => { order.push(pid); releases.set(pid, release); });
  };
  const until = async (check: () => boolean) => { for (let i = 0; i < 200 && !check(); i++) await yieldNow(); expect(check()).toBe(true); };

  test('with one place and five waiters, they go in the order they came, whichever polls first', async () => {
    const order: number[] = [];
    const releases = new Map<number, () => void>();
    const holder = await enqueue({ dir, slots: 1, waitSeconds: 0, noExitHook: true, deps: deps(100) });
    const waiting = [1, 2, 3, 4, 5].map(i => 200 + i);
    const all: Promise<void>[] = [];
    for (const pid of waiting) {
      all.push(waiter(pid, order, 1, releases));
      await until(() => queue({ dir, slots: 1, deps: deps(1) }).some(t => t.pid === pid));
    }
    holder();
    for (const pid of waiting) {
      await until(() => order.includes(pid));
      expect(order).toEqual(waiting.slice(0, waiting.indexOf(pid) + 1));
      releases.get(pid)!();
    }
    await Promise.all(all);
  });

  test('a waiter that gave up or died does not hold the ones behind it', async () => {
    const order: number[] = [];
    const releases = new Map<number, () => void>();
    const holder = await enqueue({ dir, slots: 1, waitSeconds: 0, noExitHook: true, deps: deps(100) });
    const dead = new Set<number>();
    const first = enqueue({ dir, slots: 1, waitSeconds: 600, noExitHook: true, deps: deps(201, { alive: (pid: number) => !dead.has(pid), sleep: async (ms: number) => { clock += ms; await yieldNow(); if (dead.has(201)) throw new Error('killed'); } }) });
    first.catch(() => undefined);
    await until(() => queue({ dir, slots: 1, deps: deps(1) }).some(t => t.pid === 201));
    const second = waiter(202, order, 1, releases);
    await until(() => queue({ dir, slots: 1, deps: deps(1) }).some(t => t.pid === 202));
    dead.add(201);
    holder();
    await second;
    expect(order).toEqual([202]);
  });

  test('a run that scanned before another got its ticket in is withdrawn when it finds that one, so the one in front is not overtaken', async () => {
    // 103 sees an empty folder and means to take number 1; before its ticket is in place 101 takes number 1 (and holds the only place).
    let stalled = false;
    const startedAt = (pid: number) => {
      if (pid === 103 && !stalled) { stalled = true; plant('0000000001-eeeeeeeeeeee.json', { pid: 101, started: 'started-101', nonce: 'eeeeeeeeeeee', seq: 1, at: new Date(clock).toISOString() }); }
      return `started-${pid}`;
    };
    await expect(acquire({ dir, slots: 1, waitSeconds: 0, noExitHook: true, deps: deps(103, { startedAt }) })).rejects.toThrow(/#1 in the queue[\s\S]*running: pid 101/);
    expect(pids()).toEqual([101]);
    // It asked again with a number above 101's: behind it, never in front.
    stalled = false;
    let first = true;
    await expect(acquire({ dir, slots: 1, waitSeconds: 5, noExitHook: true, deps: deps(104, { sleep: async (ms: number) => { clock += ms; if (first) { first = false; expect(files().map(f => Number(f.slice(0, 10)))).toEqual([1, 2]); } } }) })).rejects.toThrow();
  });
});

describe('real processes', () => {
  const RQ = fileURLToPath(new URL('../../../../scripts/run-queue.mjs', import.meta.url));
  let marks: string;
  let log: string;
  beforeEach(() => { marks = join(dir, 'marks'); log = join(dir, 'log.txt'); mkdirSync(marks); writeFileSync(log, ''); });

  /** A process that takes a place, records how many processes hold one (including itself) in the log, keeps it for `hold` ms and lets go. */
  const child = (slots: number, hold: number, folder = join(dir, 'queue')) => {
    const code = `import(${JSON.stringify(RQ)}).then(async m => {
      const fs = await import('node:fs');
      const [dir, marks, log, slots, hold] = process.argv.slice(1);
      const release = await m.acquire({ dir, slots: Number(slots), waitSeconds: 120 });
      fs.writeFileSync(marks + '/' + process.pid, '');
      fs.appendFileSync(log, process.pid + ' in ' + fs.readdirSync(marks).length + '\\n');
      await new Promise(r => setTimeout(r, Number(hold)));
      fs.rmSync(marks + '/' + process.pid);
      release();
    }).catch(e => { console.error(e.message); process.exit(3); });`;
    const proc = spawn(process.execPath, ['-e', code, folder, marks, log, String(slots), String(hold)], { stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    proc.stderr!.on('data', d => { stderr += d; });
    const done = new Promise<number | null>(resolve => proc.once('exit', code => resolve(code)));
    return { proc, done, stderr: () => stderr };
  };
  const entries = () => readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(l => { const [pid, , n] = l.split(' '); return { pid: Number(pid), holding: Number(n) }; });
  const deadPid = () => spawnSync(process.execPath, ['-e', '0']).pid!;

  test('eight runs contend for two places over tickets left by dead runs: never more than two hold one, and all get through', async () => {
    const folder = join(dir, 'queue');
    mkdirSync(folder);
    const gone = deadPid();
    for (const [n, nonce] of [[3, 'aaaaaaaaaaaa'], [4, 'bbbbbbbbbbbb'], [9, 'cccccccccccc']] as const) {
      writeFileSync(join(folder, `${String(n).padStart(10, '0')}-${nonce}.json`), JSON.stringify({ pid: gone, nonce, seq: n, started: 'long ago', at: new Date().toISOString() }));
    }
    const runs = Array.from({ length: 8 }, () => child(2, 120));
    expect(await Promise.all(runs.map(r => r.done))).toEqual(Array(8).fill(0));
    const seen = entries();
    expect(seen).toHaveLength(8);
    expect(Math.max(...seen.map(e => e.holding))).toBeLessThanOrEqual(2);
    expect(readdirSync(folder).filter(f => f.endsWith('.json'))).toEqual([]);
  }, 60_000);

  test('the same, three more times over, with holders that crash: never more than two at once', async () => {
    const folder = join(dir, 'queue');
    for (let round = 0; round < 3; round++) {
      const runs = Array.from({ length: 6 }, () => child(2, 60));
      await new Promise(resolve => setTimeout(resolve, 40));
      runs[0]!.proc.kill('SIGKILL');
      const codes = await Promise.all(runs.map(r => r.done));
      expect(codes.slice(1)).toEqual(Array(5).fill(0));
      for (const mark of readdirSync(marks)) if (!existsSync(join(marks, mark)) || mark === String(runs[0]!.proc.pid)) rmSync(join(marks, mark), { force: true });
    }
    expect(Math.max(...entries().map(e => e.holding))).toBeLessThanOrEqual(2);
    expect(readdirSync(join(dir, 'queue')).filter(f => f.endsWith('.json')).length).toBeLessThanOrEqual(1);
    void folder;
  }, 60_000);

  test('runs that come one after another go in that order, with one place', async () => {
    const folder = join(dir, 'queue');
    const runs: ReturnType<typeof child>[] = [];
    for (let i = 0; i < 6; i++) {
      runs.push(child(1, 50));
      for (let w = 0; w < 400 && queue({ dir: folder, slots: 1 }).length < Math.min(i + 1, 6) && runs[i]!.proc.exitCode === null; w++) await new Promise(resolve => setTimeout(resolve, 25));
    }
    expect(await Promise.all(runs.map(r => r.done))).toEqual(Array(6).fill(0));
    expect(entries().map(e => e.pid)).toEqual(runs.map(r => r.proc.pid));
    expect(Math.max(...entries().map(e => e.holding))).toBe(1);
  }, 60_000);

  test('a live holder blocks, and a holder killed with SIGKILL (no clean-up) leaves a ticket that the next run ignores', async () => {
    const folder = join(dir, 'queue');
    const holder = child(1, 60_000);
    for (let w = 0; w < 400 && entries().length === 0; w++) await new Promise(resolve => setTimeout(resolve, 25));
    const refused = spawnSync(process.execPath, ['-e', `import(${JSON.stringify(RQ)}).then(m => m.acquire({ dir: process.argv[1], slots: 1, waitSeconds: 0 })).then(() => console.log('got it')).catch(e => { console.error(e.message); process.exit(3); });`, folder], { encoding: 'utf8' });
    expect(refused.status).toBe(3);
    expect(refused.stderr).toContain(`pid ${holder.proc.pid}`);
    expect(startedAt(holder.proc.pid!)).toBeTruthy();
    holder.proc.kill('SIGKILL');
    await holder.done;
    expect(readdirSync(folder).filter(f => f.endsWith('.json'))).toHaveLength(1);
    const next = spawnSync(process.execPath, ['-e', `import(${JSON.stringify(RQ)}).then(m => m.acquire({ dir: process.argv[1], slots: 1, waitSeconds: 0 })).then(() => console.log('got it')).catch(e => { console.error(e.message); process.exit(3); });`, folder], { encoding: 'utf8' });
    expect(next.status).toBe(0);
    expect(next.stdout).toContain('got it');
    expect(readdirSync(folder).filter(f => f.endsWith('.json'))).toEqual([]);
  }, 30_000);
});

describe('wiring', () => {
  test('both suites use the global setup, which takes the lock', () => {
    for (const pkg of ['plugin', 'tui']) {
      const config = readFileSync(fileURLToPath(new URL(`../../../${pkg}/vitest.config.ts`, import.meta.url)), 'utf8');
      expect(config).toContain("globalSetup: ['../../scripts/test-global-setup.mjs']");
    }
  });

  test('no tracked symlink points at an absolute path on someone\'s machine (a dependency folder is ignored, not committed)', () => {
    const root = fileURLToPath(new URL('../../../../', import.meta.url));
    const listed = spawnSync('git', ['ls-files', '-s'], { cwd: root, encoding: 'utf8' });
    if (listed.status !== 0) return;
    expect(listed.stdout.split('\n').filter(line => line.startsWith('120000') && line.includes('node_modules'))).toEqual([]);
    expect(readFileSync(join(root, '.gitignore'), 'utf8')).toMatch(/^node_modules$/m);
  });
});
