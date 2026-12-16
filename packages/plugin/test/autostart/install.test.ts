import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, expect, test } from 'vitest';
import { describeStatus, installAutostart, statusAutostart, uninstallAutostart, type InstallEnv, type InstallOptions } from '../../server/autostart/install';
import { LABEL, plistPath } from '../../server/autostart/plist';
import { fail, fakeExec, ok, tmp } from './helpers';

let root: string;
let loaded: boolean;
let bundle: string;
let calls: string[];
let e: InstallEnv;
let options: InstallOptions;
let bootstrapFails: boolean;

beforeEach(() => {
  root = tmp('autostart');
  mkdirSync(join(root, 'dist'));
  bundle = join(root, 'dist', 'agent-teams.mjs');
  writeFileSync(bundle, '// bundle');
  loaded = false;
  bootstrapFails = false;
  const fake = fakeExec((file, args) => {
    if (file !== 'launchctl') return undefined;
    if (args[0] === 'print') return loaded ? ok(`${LABEL} = {\n\tlast exit code = 0\n}`) : fail(113, 'Could not find service');
    if (args[0] === 'bootstrap') { if (bootstrapFails) return fail(5, 'Bootstrap failed: 5: Input/output error'); loaded = true; }
    if (args[0] === 'bootout') loaded = false;
    return undefined;
  });
  calls = fake.calls;
  e = { exec: fake.exec, domain: 'gui/501', dir: join(root, 'LaunchAgents'), home: root, platform: 'darwin', env: { AGENT_TEAMS_HOME: join(root, 'home'), PATH: '/usr/bin' } };
  options = { node: '/opt/homebrew/bin/node', bundle, paseo: '/opt/homebrew/bin/paseo', opencode: '/Users/me/.opencode/bin/opencode' };
});

const mutating = () => calls.filter(c => /launchctl (bootstrap|bootout)/.test(c));

describe('autostart install', () => {
  test('writes the plist and loads it with launchctl bootstrap into the user\'s gui domain', async () => {
    const out = await installAutostart(e, options);
    expect(out.ok).toBe(true);
    const plist = readFileSync(plistPath(e.dir), 'utf8');
    expect(plist).toContain(`<string>${bundle}</string>`);
    expect(plist).toContain('/opt/homebrew/bin:/Users/me/.opencode/bin:');
    expect(calls).toContain(`launchctl bootstrap gui/501 ${plistPath(e.dir)}`);
    expect(existsSync(join(root, 'home', 'logs'))).toBe(true);
  });

  test('is idempotent: installing again changes nothing and does not run the job again', async () => {
    await installAutostart(e, options);
    calls.length = 0;
    const again = await installAutostart(e, options);
    expect(again.lines[0]).toMatch(/already installed and loaded/);
    expect(mutating()).toEqual([]);
  });

  test('a changed bundle path reloads it: bootout, new plist, bootstrap', async () => {
    await installAutostart(e, options);
    calls.length = 0;
    const other = join(root, 'dist', 'other.mjs');
    writeFileSync(other, '//');
    await installAutostart(e, { ...options, bundle: other });
    expect(mutating()).toEqual([`launchctl bootout gui/501/${LABEL}`, `launchctl bootstrap gui/501 ${plistPath(e.dir)}`]);
    expect(readFileSync(plistPath(e.dir), 'utf8')).toContain(other);
  });

  test('a plist that is there but not loaded is loaded, without a bootout', async () => {
    await installAutostart(e, options);
    loaded = false;
    calls.length = 0;
    await installAutostart(e, options);
    expect(mutating()).toEqual([`launchctl bootstrap gui/501 ${plistPath(e.dir)}`]);
  });

  test('--dry-run changes nothing', async () => {
    const out = await installAutostart(e, { ...options, dryRun: true });
    expect(out.lines[0]).toMatch(/would write .*dry run/);
    expect(existsSync(plistPath(e.dir))).toBe(false);
    expect(mutating()).toEqual([]);
  });

  test('refuses off macOS, and without a built bundle', async () => {
    expect((await installAutostart({ ...e, platform: 'linux' }, options)).lines[0]).toMatch(/macOS only/);
    const missing = await installAutostart(e, { ...options, bundle: join(root, 'nope.mjs') });
    expect(missing.ok).toBe(false);
    expect(missing.lines[0]).toMatch(/build the CLI first/);
    expect(calls.filter(c => c.startsWith('launchctl'))).toEqual([]);
  });

  test('a failed bootstrap is reported with launchctl\'s reason', async () => {
    bootstrapFails = true;
    const out = await installAutostart(e, options);
    expect(out.ok).toBe(false);
    expect(out.lines[0]).toMatch(/bootstrap failed \(exit 5\): Bootstrap failed: 5/);
  });
});

describe('autostart uninstall', () => {
  test('boots the job out and removes the plist; a second time is a no-op', async () => {
    await installAutostart(e, options);
    calls.length = 0;
    const out = await uninstallAutostart(e);
    expect(out.ok).toBe(true);
    expect(mutating()).toEqual([`launchctl bootout gui/501/${LABEL}`]);
    expect(existsSync(plistPath(e.dir))).toBe(false);
    expect(out.lines[0]).toMatch(/left as they are/);
    calls.length = 0;
    expect((await uninstallAutostart(e)).lines[0]).toMatch(/not installed/);
    expect(mutating()).toEqual([]);
  });

  test('a plist that was never loaded is just removed; --dry-run removes nothing', async () => {
    mkdirSync(e.dir!, { recursive: true });
    writeFileSync(plistPath(e.dir), 'x');
    expect((await uninstallAutostart(e, { dryRun: true })).lines[0]).toMatch(/would remove/);
    expect(existsSync(plistPath(e.dir))).toBe(true);
    await uninstallAutostart(e);
    expect(existsSync(plistPath(e.dir))).toBe(false);
    expect(mutating()).toEqual([]);
  });

  test('keeps the plist when the bootout fails', async () => {
    await installAutostart(e, options);
    const real = e.exec;
    e = { ...e, exec: async (f, a, o) => (a[0] === 'bootout' ? fail(36, 'Operation not permitted') : real(f, a, o)) };
    const out = await uninstallAutostart(e);
    expect(out.ok).toBe(false);
    expect(existsSync(plistPath(e.dir))).toBe(true);
  });
});

describe('autostart status', () => {
  const probe = { paseo: 'paseo', opencode: 'opencode', answers: async () => true };

  test('says installed and loaded, the last run, and the health of both servers', async () => {
    await installAutostart(e, options);
    mkdirSync(join(root, 'home', 'logs'), { recursive: true });
    writeFileSync(join(root, 'home', 'logs', 'autostart.log'), '2026-12-16T05:00:00.000Z run start\n2026-12-16T05:00:02.000Z run done ok: paseo running, opencode running, nothing started\n');
    const real = e.exec;
    e = { ...e, exec: async (f, a, o) => f === 'paseo' ? ok(JSON.stringify({ localDaemon: 'running', pid: 17231, listen: '127.0.0.1:6767' })) : f === 'opencode' ? ok('http://127.0.0.1:49374\n') : real(f, a, o) };
    const status = await statusAutostart(e, options, probe);
    expect(status).toMatchObject({ installed: true, loaded: true, current: true, lastExit: '0', lastRun: { result: 'ok' }, daemon: 'running (pid 17231, 127.0.0.1:6767)', opencode: 'running (http://127.0.0.1:49374)' });
    expect(describeStatus(status)).toBe(`autostart: installed, loaded, last exit code 0\nlast run: 2026-12-16T05:00:02.000Z ok: paseo running, opencode running, nothing started\npaseo daemon: running (pid 17231, 127.0.0.1:6767)\nopencode server: running (http://127.0.0.1:49374)\n`);
  });

  test('a job that is running its first time has no exit code yet', async () => {
    await installAutostart(e, options);
    const real = e.exec;
    e = { ...e, exec: async (f, a, o) => (f === 'launchctl' && a[0] === 'print' ? ok(`${LABEL} = {\n\tstate = running\n\tlast exit code = (never exited)\n}`) : real(f, a, o)) };
    expect(describeStatus(await statusAutostart(e, options, probe)).split('\n')[0]).toBe('autostart: installed, loaded, last exit code (never exited)');
  });

  test('says not installed, never run, and what is down', async () => {
    const real = e.exec;
    e = { ...e, exec: async (f, a, o) => f === 'paseo' ? fail(1, 'not running') : f === 'opencode' ? fail(1) : real(f, a, o) };
    const text = describeStatus(await statusAutostart(e, options, probe));
    expect(text).toContain('autostart: not installed');
    expect(text).toContain('last run: never');
    expect(text).toContain('paseo daemon: not running');
    expect(text).toContain('opencode server: not running');
  });

  test('flags a plist that differs from what install would write, and an unloaded job', async () => {
    await installAutostart(e, options);
    writeFileSync(plistPath(e.dir), 'old');
    loaded = false;
    const text = describeStatus(await statusAutostart(e, options, probe));
    expect(text).toMatch(/installed \(the plist differs.*\), NOT loaded/);
  });
});
