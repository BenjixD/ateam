// The sidebar OpenCode loads is a copy (~/.config/opencode/plugins/agent-teams/tui.js). A build that leaves it behind keeps showing an old
// bug ("<member> has no pane" after a click) long after the fix is merged and built, so `npm run build` refreshes an installed copy.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const script = join(__dirname, '..', 'scripts', 'install.mjs');
let work: string;
let config: string;
const installed = () => join(config, 'plugins', 'agent-teams', 'tui.js');
const run = (...args: string[]) => execFileSync(process.execPath, [script, ...args], { cwd: work, env: { ...process.env, OPENCODE_CONFIG_DIR: config }, encoding: 'utf8' });

beforeEach(() => {
  work = mkdtempSync(join(tmpdir(), 'tui-install-'));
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
});
