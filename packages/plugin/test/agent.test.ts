import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { agentsDirOf, cliShim, installAgent, onPath, removeAgent, shimBundle } from '../server/agent/install';

let root: string;
let source: string;
let dir: string;
let binDir: string;
let bundle: string;

const write = (path: string, text: string) => { mkdirSync(join(path, '..'), { recursive: true }); writeFileSync(path, text); };

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'agent-teams-agent-'));
  source = join(root, 'repo', 'agents', 'orchestrator.md');
  bundle = join(root, 'repo', 'dist', 'agent-teams.mjs');
  write(source, '---\nmode: primary\n---\nbody');
  dir = join(root, 'home', '.config', 'opencode', 'agents');
  binDir = join(root, 'home', '.local', 'bin');
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const actions = (results: { skill: string; action: string }[]) => results.map(r => [r.skill, r.action]);

describe('agentsDirOf and onPath', () => {
  test('opencode\'s agents folder, honouring $XDG_CONFIG_HOME', () => {
    expect(agentsDirOf({}, '/h')).toBe('/h/.config/opencode/agents');
    expect(agentsDirOf({ XDG_CONFIG_HOME: '/x' }, '/h')).toBe('/x/opencode/agents');
  });

  test('whether a folder is on PATH', () => {
    expect(onPath('/h/.local/bin', { PATH: '/usr/bin:/h/.local/bin/' })).toBe(true);
    expect(onPath('/h/.local/bin', { PATH: '/usr/bin' })).toBe(false);
  });
});

describe('installAgent', () => {
  test('links the agent and writes the command; a second run changes nothing', () => {
    expect(actions(installAgent({ source, dir, binDir, bundle }))).toEqual([['orchestrator.md', 'linked'], ['ateam', 'written'], ['agent-teams', 'written']]);
    expect(readlinkSync(join(dir, 'orchestrator.md'))).toBe(source);
    expect(readFileSync(join(binDir, 'agent-teams'), 'utf8')).toBe(cliShim(bundle));
    expect(readFileSync(join(binDir, 'ateam'), 'utf8')).toBe(cliShim(bundle));
    expect(statSync(join(binDir, 'agent-teams')).mode & 0o111).toBeTruthy();
    expect(statSync(join(binDir, 'ateam')).mode & 0o111).toBeTruthy();
    expect(actions(installAgent({ source, dir, binDir, bundle }))).toEqual([['orchestrator.md', 'unchanged'], ['ateam', 'unchanged'], ['agent-teams', 'unchanged']]);
  });

  test('copy mode copies the file; switching back to a link replaces the copy', () => {
    expect(actions(installAgent({ source, dir, bundle, mode: 'copy' }))).toEqual([['orchestrator.md', 'copied']]);
    expect(lstatSync(join(dir, 'orchestrator.md')).isSymbolicLink()).toBe(false);
    expect(actions(installAgent({ source, dir, bundle, mode: 'copy' }))).toEqual([['orchestrator.md', 'unchanged']]);
    expect(actions(installAgent({ source, dir, bundle }))).toEqual([['orchestrator.md', 'replaced']]);
    expect(lstatSync(join(dir, 'orchestrator.md')).isSymbolicLink()).toBe(true);
  });

  test('an edited orchestrator.md and someone else\'s agent-teams command are skipped unless --force', () => {
    write(join(dir, 'orchestrator.md'), 'mine');
    write(join(binDir, 'agent-teams'), '#!/bin/sh\necho other\n');
    expect(actions(installAgent({ source, dir, binDir, bundle }))).toEqual([['orchestrator.md', 'skipped'], ['ateam', 'written'], ['agent-teams', 'skipped']]);
    expect(readFileSync(join(dir, 'orchestrator.md'), 'utf8')).toBe('mine');
    const forced = installAgent({ source, dir, binDir, bundle, force: true });
    expect(forced[0]).toMatchObject({ action: 'replaced', detail: 'was a file' });
    expect(readFileSync(join(binDir, 'agent-teams'), 'utf8')).toBe(cliShim(bundle));
  });

  test('an older agent-teams command (another checkout) is replaced without --force', () => {
    write(join(binDir, 'agent-teams'), '#!/bin/sh\nexec node "$HOME/old/agent-teams/dist/agent-teams.mjs" "$@"\n');
    chmodSync(join(binDir, 'agent-teams'), 0o755);
    expect(actions(installAgent({ source, dir, binDir, bundle }))).toEqual([['orchestrator.md', 'linked'], ['ateam', 'written'], ['agent-teams', 'replaced']]);
    expect(readFileSync(join(binDir, 'agent-teams'), 'utf8')).toBe(cliShim(bundle));
  });

  test('someone else\'s ateam command is skipped on its own: agent-teams is still written', () => {
    write(join(binDir, 'ateam'), '#!/bin/sh\necho other\n');
    expect(actions(installAgent({ source, dir, binDir, bundle }))).toEqual([['orchestrator.md', 'linked'], ['ateam', 'skipped'], ['agent-teams', 'written']]);
    expect(readFileSync(join(binDir, 'ateam'), 'utf8')).toBe('#!/bin/sh\necho other\n');
    expect(actions(removeAgent({ source, dir, binDir, bundle }))).toEqual([['orchestrator.md', 'removed'], ['ateam', 'skipped'], ['agent-teams', 'removed']]);
  });

  test('a node wrapper of someone else\'s that merely mentions agent-teams is not ours: ateam is skipped, not overwritten', () => {
    const foreign = '#!/bin/sh\nexec node "/opt/agent-teams-fork/run.js" "$@"\n';
    write(join(binDir, 'ateam'), foreign);
    expect(actions(installAgent({ source, dir, binDir, bundle }))[1]).toEqual(['ateam', 'skipped']);
    expect(readFileSync(join(binDir, 'ateam'), 'utf8')).toBe(foreign);
    expect(actions(removeAgent({ source, dir, binDir, bundle }))[1]).toEqual(['ateam', 'skipped']);
    expect(readFileSync(join(binDir, 'ateam'), 'utf8')).toBe(foreign);
  });

  test('an ateam shim of an older checkout (this exact shape) is upgraded without --force', () => {
    write(join(binDir, 'ateam'), cliShim('/old/checkout/dist/agent-teams.mjs'));
    expect(actions(installAgent({ source, dir, binDir, bundle }))[1]).toEqual(['ateam', 'replaced']);
    expect(readFileSync(join(binDir, 'ateam'), 'utf8')).toBe(cliShim(bundle));
  });

  test('a link named ateam is left alone by install and by remove, even when it points at the current shim', () => {
    write(join(binDir, 'real'), cliShim(bundle));
    symlinkSync(join(binDir, 'real'), join(binDir, 'ateam'));
    expect(actions(installAgent({ source, dir, binDir, bundle }))[1]).toEqual(['ateam', 'skipped']);
    expect(lstatSync(join(binDir, 'ateam')).isSymbolicLink()).toBe(true);
    expect(actions(removeAgent({ source, dir, binDir, bundle }))[1]).toEqual(['ateam', 'skipped']);
    expect(lstatSync(join(binDir, 'ateam')).isSymbolicLink()).toBe(true);
  });

  test('shimBundle reads the bundle only from the whole shim', () => {
    expect(shimBundle(cliShim('/x/dist/agent-teams.mjs'))).toBe('/x/dist/agent-teams.mjs');
    for (const text of ['', '#!/bin/sh\necho other\n', cliShim('/x/other.js'), `${cliShim('/x/agent-teams.mjs')}echo more\n`, '#!/bin/sh\nexec node "/x/agent-teams.mjs" "$@" extra\n']) expect(shimBundle(text)).toBeUndefined();
  });

  test('--dry-run reports and changes nothing', () => {
    expect(actions(installAgent({ source, dir, binDir, bundle, dryRun: true }))).toEqual([['orchestrator.md', 'linked'], ['ateam', 'written'], ['agent-teams', 'written']]);
    expect(existsSync(dir)).toBe(false);
    expect(existsSync(binDir)).toBe(false);
  });
});

describe('the package bin (G22 C1)', () => {
  test('ateam and agent-teams run the same bundle', () => {
    const { bin } = JSON.parse(readFileSync(join(__dirname, '../package.json'), 'utf8'));
    expect(bin).toEqual({ ateam: 'dist/agent-teams.mjs', 'agent-teams': 'dist/agent-teams.mjs' });
  });
});

describe('removeAgent', () => {
  test('removes its own link and command, leaves an edited file alone', () => {
    installAgent({ source, dir, binDir, bundle });
    expect(actions(removeAgent({ source, dir, binDir, bundle }))).toEqual([['orchestrator.md', 'removed'], ['ateam', 'removed'], ['agent-teams', 'removed']]);
    expect(actions(removeAgent({ source, dir, binDir, bundle }))).toEqual([['orchestrator.md', 'missing'], ['ateam', 'missing'], ['agent-teams', 'missing']]);
    write(join(dir, 'orchestrator.md'), 'mine');
    expect(actions(removeAgent({ source, dir, bundle }))).toEqual([['orchestrator.md', 'skipped']]);
    expect(readFileSync(join(dir, 'orchestrator.md'), 'utf8')).toBe('mine');
  });
});
