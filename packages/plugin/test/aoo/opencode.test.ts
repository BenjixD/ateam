import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import type { Exec } from '../../server/autostart/exec';
import { findOpencode, notFoundMessage, openOpencode, sessionArgs } from '../../server/aoo/opencode';

let root: string;
let home: string;
const program = (file: string) => {
  mkdirSync(join(file, '..'), { recursive: true });
  writeFileSync(file, '#!/bin/sh\n');
  chmodSync(file, 0o755);
  return file;
};
const noShell: Exec = async () => ({ code: 1, stdout: '', stderr: '', timedOut: false });
const base = () => ({ home, exec: noShell, nodePath: join(root, 'node', 'bin', 'node') });

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'agent-teams-oc-'));
  home = join(root, 'home');
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe('finding opencode the way the user\'s shell does (C2)', () => {
  test('$OPENCODE_BIN wins over PATH', async () => {
    const mine = program(join(root, 'mine', 'opencode'));
    program(join(root, 'bin', 'opencode'));
    expect(await findOpencode({ OPENCODE_BIN: mine, PATH: join(root, 'bin') }, base())).toEqual({ path: mine, via: 'OPENCODE_BIN' });
  });

  test('then PATH', async () => {
    const onPath = program(join(root, 'bin', 'opencode'));
    expect(await findOpencode({ PATH: `/nowhere:${join(root, 'bin')}` }, base())).toEqual({ path: onPath, via: 'PATH' });
  });

  test('a PATH without it (the case that failed with ENOENT) falls back to ~/.opencode/bin, then the other install places', async () => {
    const installed = program(join(home, '.opencode', 'bin', 'opencode'));
    expect(await findOpencode({ PATH: '/usr/bin:/bin' }, base())).toEqual({ path: installed, via: 'an install place' });
    rmSync(installed);
    const npmBin = program(join(root, 'node', 'bin', 'opencode'));
    expect(await findOpencode({ PATH: '/usr/bin:/bin' }, base())).toMatchObject({ path: npmBin });
    const viaPrefix = program(join(root, 'prefix', 'bin', 'opencode'));
    rmSync(npmBin);
    expect(await findOpencode({ PATH: '', NPM_CONFIG_PREFIX: join(root, 'prefix') }, base())).toMatchObject({ path: viaPrefix });
  });

  test('a login shell\'s `command -v` is the last resort; its noise is ignored', async () => {
    const elsewhere = program(join(root, 'weird', 'opencode'));
    const calls: string[][] = [];
    const exec: Exec = async (file, args) => {
      calls.push([file, ...args]);
      return { code: 0, stdout: `Last login: today\n${elsewhere}\n`, stderr: '', timedOut: false };
    };
    expect(await findOpencode({ PATH: '', SHELL: '/bin/zsh' }, { ...base(), exec })).toEqual({ path: elsewhere, via: 'a login shell' });
    expect(calls).toEqual([['/bin/zsh', '-lic', 'command -v opencode']]);
  });

  test('not found: everything tried is listed, in one line that says how to set OPENCODE_BIN', async () => {
    const found = await findOpencode({ PATH: '/usr/bin', OPENCODE_BIN: '/gone/opencode', SHELL: '/bin/zsh' }, base());
    expect(found).toHaveProperty('tried');
    const message = notFoundMessage((found as { tried: string[] }).tried);
    expect(message.trimEnd().split('\n')).toHaveLength(1);
    expect(message).toContain('/gone/opencode (OPENCODE_BIN)');
    expect(message).toContain('PATH');
    expect(message).toContain(join(home, '.opencode', 'bin', 'opencode'));
    expect(message).toContain('/opt/homebrew/bin/opencode');
    expect(message).toContain("zsh -lic 'command -v opencode'");
    expect(message).toContain('Set OPENCODE_BIN=/path/to/opencode');
  });

  test('a file that is not executable is not taken', async () => {
    writeFileSync(join(root, 'opencode'), 'x');
    expect(await findOpencode({ PATH: root }, base())).toHaveProperty('tried');
  });
});

describe('the arguments for the installed opencode', () => {
  const help = (stdout: string): Exec => async () => ({ code: 0, stdout, stderr: '', timedOut: false });
  test('opencode 2 has no attach subcommand: the TUI takes --session itself', async () => {
    expect(await sessionArgs('oc', 'ses_1', {}, help('SUBCOMMANDS\n  upgrade, update    Upgrade\n  run                Run OpenCode with a message\n'))).toEqual(['--session', 'ses_1']);
  });
  test('an older opencode that lists attach is opened with it', async () => {
    expect(await sessionArgs('oc', 'ses_1', {}, help('Commands:\n  opencode attach <url>  attach to a running server\n'))).toEqual(['attach', '--session', 'ses_1']);
  });
  test('a help that cannot be read falls back to --session', async () => {
    expect(await sessionArgs('oc', 'ses_1', {}, async () => ({ code: 127, stdout: '', stderr: '', timedOut: false }))).toEqual(['--session', 'ses_1']);
  });
});

describe('opening the session', () => {
  test('runs the found opencode with the session, in the team\'s folder, and returns its exit code', async () => {
    const oc = program(join(root, 'bin', 'opencode'));
    const started: unknown[] = [];
    const code = await openOpencode('ses_9', { PATH: join(root, 'bin') }, root, {
      ...base(), exec: async () => ({ code: 0, stdout: 'opencode', stderr: '', timedOut: false }),
      start: async (file, args, options) => { started.push({ file, args, cwd: options.cwd }); return 0; },
    });
    expect(code).toBe(0);
    expect(started).toEqual([{ file: oc, args: ['--session', 'ses_9'], cwd: root }]);
  });

  test('a team folder that is gone is not passed as the cwd (that would be ENOENT too)', async () => {
    const oc = program(join(root, 'bin', 'opencode'));
    const started: Array<{ cwd?: string }> = [];
    await openOpencode('ses_9', { PATH: join(root, 'bin') }, join(root, 'gone'), { ...base(), start: async (_f, _a, options) => { started.push({ cwd: options.cwd }); return 0; } });
    expect(oc).toBeTruthy();
    expect(started).toEqual([{ cwd: undefined }]);
  });

  test('opencode not found: one line on stderr, 127, nothing started', async () => {
    const lines: string[] = [];
    let started = false;
    const code = await openOpencode('ses_9', { PATH: '' }, undefined, { ...base(), err: text => lines.push(text), start: async () => { started = true; return 0; } });
    expect(code).toBe(127);
    expect(started).toBe(false);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/could not find opencode.*OPENCODE_BIN/);
  });
});
