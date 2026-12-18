// G8 C1: the test runs leave no temp folders behind (scripts/test-global-setup.mjs, scripts/clean-test-tmp.mjs).
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { leftovers, TEST_FOLDER, TEST_PREFIXES } from '../../../../scripts/clean-test-tmp.mjs';
import { ownTmp, RUN_PREFIX, sweepDeadRuns } from '../../../../scripts/test-global-setup.mjs';

const SETUP = fileURLToPath(new URL('../../../../scripts/test-global-setup.mjs', import.meta.url));
let base: string;
beforeEach(() => { base = mkdtempSync(join(tmpdir(), 'agent-teams-tmptest-')); });
afterEach(() => rmSync(base, { recursive: true, force: true }));

const age = (path: string, hours: number) => { const t = new Date(Date.now() - hours * 3600_000); utimesSync(path, t, t); };

describe('a run has a temp folder of its own', () => {
  test('TMPDIR points into it while the run goes, and undoing removes it and puts TMPDIR back', () => {
    const env: NodeJS.ProcessEnv = { TMPDIR: '/before' };
    const undo = ownTmp(env, base);
    expect(env.TMPDIR!.startsWith(join(base, `${RUN_PREFIX}${process.pid}-`))).toBe(true);
    mkdirSync(join(env.TMPDIR!, 'made-by-a-test'));
    undo();
    undo();
    expect(env.TMPDIR).toBe('/before');
    expect(readdirSync(base)).toEqual([]);
  });

  test('with no TMPDIR before, none is left after', () => {
    const env: NodeJS.ProcessEnv = {};
    ownTmp(env, base)();
    expect('TMPDIR' in env).toBe(false);
  });

  test('the next run removes the folders of runs whose process is gone, and only those', () => {
    for (const name of [`${RUN_PREFIX}111-aaaaaa`, `${RUN_PREFIX}222-bbbbbb`, `${RUN_PREFIX}333-notasixchars`, `${RUN_PREFIX}333`, 'unrelated']) mkdirSync(join(base, name));
    expect(sweepDeadRuns(base, pid => pid === 222)).toEqual([`${RUN_PREFIX}111-aaaaaa`]);
    expect(readdirSync(base).sort()).toEqual([`${RUN_PREFIX}222-bbbbbb`, `${RUN_PREFIX}333`, `${RUN_PREFIX}333-notasixchars`, 'unrelated']);
  });

  test('a real vitest-style setup: the folder exists during the run and is gone after teardown (also when only the process exits)', () => {
    const code = `import(${JSON.stringify(SETUP)}).then(async m => { const down = await m.default(); console.log(process.env.TMPDIR); if (process.argv[1] !== 'exit') down(); });`;
    const run = (arg: string) => spawnSync(process.execPath, ['-e', code, arg], { encoding: 'utf8', env: { ...process.env, TMPDIR: base, AGENT_TEAMS_TEST_LOCK_DIR: join(base, 'locks') } });
    const torn = run('teardown');
    expect(torn.stdout.trim().startsWith(join(base, RUN_PREFIX))).toBe(true);
    expect(readdirSync(base).filter(n => n.startsWith(RUN_PREFIX))).toEqual([]);
    const exited = run('exit');
    expect(exited.stdout.trim()).toContain(RUN_PREFIX);
    expect(readdirSync(base).filter(n => n.startsWith(RUN_PREFIX))).toEqual([]);
  });
});

describe('the one-off clean-up', () => {
  const make = (name: string, hours: number) => { const p = join(base, name); mkdirSync(p); age(p, hours); return p; };

  test('matches exactly the suites\' prefixes followed by mkdtemp\'s 6 characters', () => {
    for (const name of ['agent-teams-tasks-aB3xYz', 'agent-teams-autostart-run-a1b2c3', 'agent-teams-watchdog-e2e-QwErTy', 'at-tui-abcdef', 'paseo-dot-ABCDEF', 'agent-teams-wt-FxqjBC']) expect(TEST_FOLDER.test(name), name).toBe(true);
    for (const name of ['agent-teams-tasks', 'agent-teams-tasks-abc', 'agent-teams-tasks-abcdefg', 'agent-teams', 'agent-teams-', 'my-agent-teams-tasks-abcdef', 'at-tui-abcdef.log', 'opencode', 'paseo-dot', 'agent-teams-Tasks-abcdef']) expect(TEST_FOLDER.test(name), name).toBe(false);
  });

  test('does not match other agent-teams folders that look alike: a name no test uses is never removed', () => {
    for (const name of ['agent-teams-personal-data-abcdef', 'agent-teams-backup-abcdef', 'agent-teams-prod-abcdef', 'agent-teams-notes-abcdef', 'agent-teams-testrun-abcdef', 'agent-teams-tasks-extra-abcdef', 'agent-teams-calibration-x-abcdef', 'calibration-abcdef', 'at-tui-x-abcdef', 'paseo-dot-x-abcdef']) expect(TEST_FOLDER.test(name), name).toBe(false);
  });

  test('lists every prefix the tests pass to mkdtemp: a new one that is not in the list fails here', () => {
    const roots = ['../../test', '../../../tui/test'].map(r => fileURLToPath(new URL(r, import.meta.url)));
    const used = new Set<string>();
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const path = join(dir, entry.name);
        if (entry.isDirectory()) { walk(path); continue; }
        if (!/\.tsx?$/.test(entry.name) || entry.name === 'testTmp.test.ts' || entry.name === 'fullRunLock.test.ts') continue;
        const text = readFileSync(path, 'utf8');
        for (const m of text.matchAll(/mkdtemp(?:Sync)?\([^,()]*(?:\([^)]*\))?[^,()]*,\s*['`]([^'`$]*)['`]/g)) used.add(m[1]!);
        for (const m of text.matchAll(/\btmp\('([a-z0-9-]+)'/g)) used.add(`agent-teams-${m[1]}-`);
      }
    };
    roots.forEach(walk);
    expect(used.size).toBeGreaterThan(20);
    // Too generic to remove by name (or not this suite's): the run's own TMPDIR takes them away.
    const elsewhere = new Set(['agent-teams-calibration-', 'calibration-', 'calibration-probe-sibling-', 'calibration-test-', 'calibration-test-job-', 'iterm-mcp-expand-', 'policy-git-']);
    expect([...used].filter(p => !TEST_PREFIXES.includes(p) && !elsewhere.has(p))).toEqual([]);
  });

  test('lists only matching folders older than the limit; leaves files, links and look-alikes alone', () => {
    const old = make('agent-teams-tasks-aaaaaa', 3);
    make('agent-teams-tasks-bbbbbb', 0.2);
    make('agent-teams-other', 3);
    make('opencode', 3);
    writeFileSync(join(base, 'agent-teams-tasks-cccccc'), 'a file');
    age(join(base, 'agent-teams-tasks-cccccc'), 3);
    symlinkSync(old, join(base, 'agent-teams-tasks-dddddd'));
    expect(leftovers(base)).toEqual([old]);
    expect(leftovers(base, { olderThanMs: 0 })).toContain(join(base, 'agent-teams-tasks-bbbbbb'));
  });

  test('a run folder is listed only when its process is gone', () => {
    const run = make(`${RUN_PREFIX}4242-abcdef`, 3);
    expect(leftovers(base, { isAlive: () => true })).toEqual([]);
    expect(leftovers(base, { isAlive: () => false })).toEqual([run]);
  });

  test('without --remove it removes nothing; with it, only what it listed', () => {
    const script = fileURLToPath(new URL('../../../../scripts/clean-test-tmp.mjs', import.meta.url));
    const old = make('agent-teams-tasks-aaaaaa', 3);
    const fresh = make('agent-teams-tasks-bbbbbb', 0.1);
    const dry = spawnSync(process.execPath, [script, '--dir', base], { encoding: 'utf8' });
    expect(dry.stdout).toMatch(/1 leftover test folder\(s\)[\s\S]*agent-teams-tasks-\*[\s\S]*Nothing removed/);
    expect(existsSync(old)).toBe(true);
    const real = spawnSync(process.execPath, [script, '--dir', base, '--remove'], { encoding: 'utf8' });
    expect(real.stdout).toMatch(/Removed 1 folder\(s\), freed about/);
    expect(existsSync(old)).toBe(false);
    expect(existsSync(fresh)).toBe(true);
  });
});
