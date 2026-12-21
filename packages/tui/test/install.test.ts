// The sidebar OpenCode loads is a copy (~/.config/opencode/plugins/agent-teams/tui.js). A build that leaves it behind keeps showing an old
// bug ("<member> has no pane" after a click) long after the fix is merged and built, so `npm run build` refreshes an installed copy.
import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const script = join(__dirname, '..', 'scripts', 'install.mjs');
let work: string;
let config: string;
const installed = () => join(config, 'plugins', 'agent-teams', 'tui.js');
const run = (...args: string[]) => execFileSync(process.execPath, [script, ...args], { cwd: work, env: { ...process.env, OPENCODE_CONFIG_DIR: config }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
const folder = () => join(config, 'plugins', 'agent-teams');

beforeEach(() => {
  work = mkdtempSync(join(tmpdir(), 'agent-teams-tui-install-'));
  config = join(work, 'config');
  mkdirSync(join(work, 'dist'));
  writeFileSync(join(work, 'dist', 'tui.js'), 'new build');
});
afterEach(() => rmSync(work, { recursive: true, force: true }));

describe('installing the sidebar', () => {
  it('`npm run build` ends by refreshing the installed copy', () => {
    const scripts = JSON.parse(readFileSync(join(__dirname, '..', 'package.json'), 'utf8')).scripts as Record<string, string>;
    expect(scripts.build).toMatch(/node scripts\/build\.mjs && node scripts\/install\.mjs --if-installed$/);
  });

  it('copies the build, creating the folder', () => {
    run();
    expect(readFileSync(installed(), 'utf8')).toBe('new build');
  });

  it('--if-installed replaces an old installed copy with the new build', () => {
    mkdirSync(join(config, 'plugins', 'agent-teams'), { recursive: true });
    writeFileSync(installed(), 'old build with "has no pane"');
    run('--if-installed');
    expect(readFileSync(installed(), 'utf8')).toBe('new build');
  });

  it('--if-installed installs nothing for a user who never installed the sidebar', () => {
    expect(run('--if-installed')).toMatch(/not installed/);
    expect(existsSync(installed())).toBe(false);
  });

  it('--if-installed replaces a tui.js that is a symlink, and leaves what it pointed to alone', () => {
    const outside = join(work, 'outside.js');
    writeFileSync(outside, 'someone else\'s file');
    mkdirSync(folder(), { recursive: true });
    symlinkSync(outside, installed());
    expect(run('--if-installed')).toMatch(/symlink: the link is replaced/);
    expect(lstatSync(installed()).isSymbolicLink()).toBe(false);
    expect(readFileSync(installed(), 'utf8')).toBe('new build');
    expect(readFileSync(outside, 'utf8')).toBe("someone else's file");
    expect(readdirSync(folder())).toEqual(['tui.js']);
  });

  it('install does the same for a symlink, and for a dangling one', () => {
    mkdirSync(folder(), { recursive: true });
    symlinkSync(join(work, 'nowhere.js'), installed());
    run();
    expect(lstatSync(installed()).isSymbolicLink()).toBe(false);
    expect(existsSync(join(work, 'nowhere.js'))).toBe(false);
  });

  it('a plugin folder that is a symlink is not written to: the build warns and carries on, install fails', () => {
    const elsewhere = join(work, 'elsewhere');
    mkdirSync(elsewhere);
    mkdirSync(join(config, 'plugins'), { recursive: true });
    symlinkSync(elsewhere, folder());
    writeFileSync(join(elsewhere, 'tui.js'), 'untouched');
    expect(() => run('--if-installed')).not.toThrow();
    expect(() => run()).toThrow(/is a symlink/);
    expect(readFileSync(join(elsewhere, 'tui.js'), 'utf8')).toBe('untouched');
    expect(readdirSync(elsewhere)).toEqual(['tui.js']);
  });

  it('a `plugins` folder that is a symlink is not written through either, even when a real agent-teams folder is behind it', () => {
    const elsewhere = join(work, 'elsewhere');
    mkdirSync(join(elsewhere, 'agent-teams'), { recursive: true });
    writeFileSync(join(elsewhere, 'agent-teams', 'tui.js'), 'untouched');
    mkdirSync(config, { recursive: true });
    symlinkSync(elsewhere, join(config, 'plugins'));
    expect(() => run('--if-installed')).not.toThrow();
    expect(() => run()).toThrow(/is a symlink/);
    expect(readFileSync(join(elsewhere, 'agent-teams', 'tui.js'), 'utf8')).toBe('untouched');
    expect(readdirSync(join(elsewhere, 'agent-teams'))).toEqual(['tui.js']);
  });

  it('a symlink already at the staging path is not written through: the install stops, the link\'s target is untouched', () => {
    mkdirSync(folder(), { recursive: true });
    writeFileSync(installed(), 'old build');
    const victim = join(work, 'victim.txt');
    writeFileSync(victim, 'precious');
    symlinkSync(victim, `${installed()}.new-fixed`);
    expect(() => run('--if-installed', '--staging-suffix=fixed')).toThrow(/EEXIST/);
    expect(readFileSync(victim, 'utf8')).toBe('precious');
    expect(readFileSync(installed(), 'utf8')).toBe('old build');
    expect(lstatSync(`${installed()}.new-fixed`).isSymbolicLink()).toBe(true);
  });

  it('a config folder that is itself a symlink (a dotfiles setup) still installs', () => {
    const real = join(work, 'dotfiles-opencode');
    mkdirSync(real);
    symlinkSync(real, config);
    run();
    expect(readFileSync(join(real, 'plugins', 'agent-teams', 'tui.js'), 'utf8')).toBe('new build');
  });
});
