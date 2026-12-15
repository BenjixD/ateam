import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { describeResults, installSkills, listSkills, removeSkills, skillsDirOf } from '../server/skills/install';

let root: string;
let source: string;

const write = (path: string, text: string) => { mkdirSync(join(path, '..'), { recursive: true }); writeFileSync(path, text); };

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'agent-teams-skills-'));
  source = join(root, 'repo', 'skills');
  write(join(source, 'team-start', 'SKILL.md'), '---\nname: team-start\n---\nstart');
  write(join(source, 'team-end', 'SKILL.md'), '---\nname: team-end\n---\nend');
  write(join(source, 'not-a-skill', 'notes.md'), 'x');
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe('skillsDirOf', () => {
  test('each tool\'s folder, honouring its own environment variable', () => {
    expect(skillsDirOf('claude', {}, '/h')).toBe('/h/.claude/skills');
    expect(skillsDirOf('claude', { CLAUDE_CONFIG_DIR: '/c' }, '/h')).toBe('/c/skills');
    expect(skillsDirOf('opencode', {}, '/h')).toBe('/h/.config/opencode/skills');
    expect(skillsDirOf('opencode', { XDG_CONFIG_HOME: '/x' }, '/h')).toBe('/x/opencode/skills');
    expect(skillsDirOf('codex', {}, '/h')).toBe('/h/.codex/skills');
    expect(skillsDirOf('codex', { CODEX_HOME: '/cx' }, '/h')).toBe('/cx/skills');
  });
});

describe('installSkills', () => {
  test('lists only folders with a SKILL.md', () => {
    expect(listSkills(source)).toEqual(['team-end', 'team-start']);
  });

  test('links each skill, creating the folder; a second run changes nothing', () => {
    const dir = join(root, 'home', '.claude', 'skills');
    const first = installSkills({ source, dirs: [dir] });
    expect(first.map(r => [r.skill, r.action])).toEqual([['team-end', 'linked'], ['team-start', 'linked']]);
    expect(lstatSync(join(dir, 'team-start')).isSymbolicLink()).toBe(true);
    expect(readlinkSync(join(dir, 'team-start'))).toBe(join(source, 'team-start'));
    expect(readFileSync(join(dir, 'team-start', 'SKILL.md'), 'utf8')).toContain('start');
    expect(installSkills({ source, dirs: [dir] }).map(r => r.action)).toEqual(['unchanged', 'unchanged']);
  });

  test('copy mode copies the folder; a second run changes nothing; switching to a link replaces the copy', () => {
    const dir = join(root, 'skills');
    expect(installSkills({ source, dirs: [dir], mode: 'copy' }).map(r => r.action)).toEqual(['copied', 'copied']);
    expect(lstatSync(join(dir, 'team-end')).isSymbolicLink()).toBe(false);
    expect(installSkills({ source, dirs: [dir], mode: 'copy' }).map(r => r.action)).toEqual(['unchanged', 'unchanged']);
    expect(installSkills({ source, dirs: [dir] }).map(r => r.action)).toEqual(['replaced', 'replaced']);
    expect(lstatSync(join(dir, 'team-end')).isSymbolicLink()).toBe(true);
  });

  test('a different skill of the same name is skipped unless --force', () => {
    const dir = join(root, 'skills');
    write(join(dir, 'team-start', 'SKILL.md'), 'mine');
    const skipped = installSkills({ source, dirs: [dir] });
    expect(skipped.find(r => r.skill === 'team-start')).toMatchObject({ action: 'skipped' });
    expect(readFileSync(join(dir, 'team-start', 'SKILL.md'), 'utf8')).toBe('mine');
    const forced = installSkills({ source, dirs: [dir], force: true });
    expect(forced.find(r => r.skill === 'team-start')).toMatchObject({ action: 'replaced', detail: 'was a folder' });
    expect(lstatSync(join(dir, 'team-start')).isSymbolicLink()).toBe(true);
  });

  test('--dry-run reports and changes nothing', () => {
    const dir = join(root, 'skills');
    const results = installSkills({ source, dirs: [dir], dryRun: true });
    expect(results.map(r => r.action)).toEqual(['linked', 'linked']);
    expect(existsSync(dir)).toBe(false);
    expect(describeResults(results, true)).toContain('would be linked');
  });

  test('several folders at once', () => {
    const dirs = [join(root, 'a'), join(root, 'b')];
    installSkills({ source, dirs });
    expect(dirs.every(d => existsSync(join(d, 'team-end', 'SKILL.md')))).toBe(true);
  });

  describe('--replace-iterm', () => {
    test('removes only the links into an iterm-mcp checkout, and leaves iterm-spawn and real folders', () => {
      const dir = join(root, 'skills');
      const checkout = join(root, 'projects', 'iterm-mcp', 'skills');
      for (const name of ['iterm-fanout', 'iterm-project-status', 'iterm-spawn']) write(join(checkout, name, 'SKILL.md'), name);
      mkdirSync(dir, { recursive: true });
      symlinkSync(join(checkout, 'iterm-fanout'), join(dir, 'iterm-fanout'), 'dir');
      symlinkSync(join(checkout, 'iterm-spawn'), join(dir, 'iterm-spawn'), 'dir');
      write(join(dir, 'iterm-project-status', 'SKILL.md'), 'my own copy');
      const results = installSkills({ source, dirs: [dir], replaceIterm: true });
      const byName = Object.fromEntries(results.filter(r => r.skill.startsWith('iterm')).map(r => [r.skill, r.action]));
      expect(byName).toEqual({ 'iterm-fanout': 'removed', 'iterm-project-status': 'skipped', 'iterm-project-teardown': 'missing' });
      expect(existsSync(join(dir, 'iterm-fanout'))).toBe(false);
      expect(existsSync(join(dir, 'iterm-spawn', 'SKILL.md'))).toBe(true);
      expect(readFileSync(join(dir, 'iterm-project-status', 'SKILL.md'), 'utf8')).toBe('my own copy');
      expect(existsSync(join(checkout, 'iterm-fanout', 'SKILL.md'))).toBe(true);
    });

    test('a link to somewhere else is left alone', () => {
      const dir = join(root, 'skills');
      write(join(root, 'elsewhere', 'iterm-fanout', 'SKILL.md'), 'x');
      mkdirSync(dir, { recursive: true });
      symlinkSync(join(root, 'elsewhere', 'iterm-fanout'), join(dir, 'iterm-fanout'), 'dir');
      const result = installSkills({ source, dirs: [dir], replaceIterm: true }).find(r => r.skill === 'iterm-fanout');
      expect(result?.action).toBe('skipped');
      expect(existsSync(join(dir, 'iterm-fanout'))).toBe(true);
    });

    test('--dry-run removes nothing', () => {
      const dir = join(root, 'skills');
      const checkout = join(root, 'iterm-mcp', 'skills', 'iterm-fanout');
      write(join(checkout, 'SKILL.md'), 'x');
      mkdirSync(dir, { recursive: true });
      symlinkSync(checkout, join(dir, 'iterm-fanout'), 'dir');
      const result = installSkills({ source, dirs: [dir], replaceIterm: true, dryRun: true }).find(r => r.skill === 'iterm-fanout');
      expect(result?.action).toBe('removed');
      expect(existsSync(join(dir, 'iterm-fanout'))).toBe(true);
    });
  });
});

describe('removeSkills', () => {
  test('removes links and unchanged copies, leaves anything else of the same name', () => {
    const dir = join(root, 'skills');
    installSkills({ source, dirs: [dir] });
    rmSync(join(dir, 'team-end'));
    write(join(dir, 'team-end', 'SKILL.md'), 'edited by the user');
    const results = removeSkills({ source, dirs: [dir] });
    expect(results.map(r => [r.skill, r.action])).toEqual([['team-end', 'skipped'], ['team-start', 'removed']]);
    expect(existsSync(join(dir, 'team-start'))).toBe(false);
    expect(readFileSync(join(dir, 'team-end', 'SKILL.md'), 'utf8')).toBe('edited by the user');
    expect(removeSkills({ source, dirs: [dir] }).map(r => r.action)).toEqual(['skipped', 'missing']);
  });
});
