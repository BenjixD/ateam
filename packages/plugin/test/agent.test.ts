import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { agentsDirOf, cliShim, installAgent, onPath, removeAgent } from '../server/agent/install';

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
    expect(actions(installAgent({ source, dir, binDir, bundle }))).toEqual([['orchestrator.md', 'linked'], ['agent-teams', 'written']]);
    expect(readlinkSync(join(dir, 'orchestrator.md'))).toBe(source);
    expect(readFileSync(join(binDir, 'agent-teams'), 'utf8')).toBe(cliShim(bundle));
    expect(statSync(join(binDir, 'agent-teams')).mode & 0o111).toBeTruthy();
    expect(actions(installAgent({ source, dir, binDir, bundle }))).toEqual([['orchestrator.md', 'unchanged'], ['agent-teams', 'unchanged']]);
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
    expect(actions(installAgent({ source, dir, binDir, bundle }))).toEqual([['orchestrator.md', 'skipped'], ['agent-teams', 'skipped']]);
    expect(readFileSync(join(dir, 'orchestrator.md'), 'utf8')).toBe('mine');
    const forced = installAgent({ source, dir, binDir, bundle, force: true });
    expect(forced[0]).toMatchObject({ action: 'replaced', detail: 'was a file' });
    expect(readFileSync(join(binDir, 'agent-teams'), 'utf8')).toBe(cliShim(bundle));
  });

  test('an older agent-teams command (another checkout) is replaced without --force', () => {
    write(join(binDir, 'agent-teams'), '#!/bin/sh\nexec node "$HOME/old/agent-teams/dist/agent-teams.mjs" "$@"\n');
    chmodSync(join(binDir, 'agent-teams'), 0o755);
    expect(actions(installAgent({ source, dir, binDir, bundle }))).toEqual([['orchestrator.md', 'linked'], ['agent-teams', 'replaced']]);
    expect(readFileSync(join(binDir, 'agent-teams'), 'utf8')).toBe(cliShim(bundle));
  });

  test('--dry-run reports and changes nothing', () => {
    expect(actions(installAgent({ source, dir, binDir, bundle, dryRun: true }))).toEqual([['orchestrator.md', 'linked'], ['agent-teams', 'written']]);
    expect(existsSync(dir)).toBe(false);
    expect(existsSync(binDir)).toBe(false);
  });
});

describe('removeAgent', () => {
  test('removes its own link and command, leaves an edited file alone', () => {
    installAgent({ source, dir, binDir, bundle });
    expect(actions(removeAgent({ source, dir, binDir, bundle }))).toEqual([['orchestrator.md', 'removed'], ['agent-teams', 'removed']]);
    expect(actions(removeAgent({ source, dir, binDir, bundle }))).toEqual([['orchestrator.md', 'missing'], ['agent-teams', 'missing']]);
    write(join(dir, 'orchestrator.md'), 'mine');
    expect(actions(removeAgent({ source, dir, bundle }))).toEqual([['orchestrator.md', 'skipped']]);
    expect(readFileSync(join(dir, 'orchestrator.md'), 'utf8')).toBe('mine');
  });
});
