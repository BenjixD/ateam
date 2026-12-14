import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SHIPPED_TEMPLATES } from '../../server/teams/shipped';
import { installTemplates, loadTemplate, setUpTemplates, templateNames, templatesDir, writeIndex } from '../../server/teams/templates';

const sample = (name: string, extra = '') => `---\nformat: 1\nname: ${name}\ndescription: the ${name} team\napproval: approve-all\n---\n## a\nrole: does a${extra}\n`;

let root: string;
let shipped: Record<string, string>;
let dir: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'agent-teams-templates-'));
  shipped = {};
  dir = join(root, 'user');
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('templatesDir', () => {
  test('is under $XDG_CONFIG_HOME, else ~/.config', () => {
    expect(templatesDir({ XDG_CONFIG_HOME: '/x' })).toBe('/x/agent-teams/templates');
    expect(templatesDir({})).toMatch(/\.config\/agent-teams\/templates$/);
  });

  test('a folder set in the plugin settings replaces it, with ~ expanded', () => {
    expect(templatesDir({ XDG_CONFIG_HOME: '/x' }, '/my/templates')).toBe('/my/templates');
    expect(templatesDir({}, '~/tpl')).toBe(join(homedir(), 'tpl'));
    expect(templatesDir({ XDG_CONFIG_HOME: '/x' }, '  ')).toBe('/x/agent-teams/templates');
  });
});

describe('installTemplates', () => {
  test('copies the samples and records them', () => {
    shipped['one.md'] = sample('one');
    const result = installTemplates({ shipped, dir });
    expect(result).toEqual({ written: ['one.md'], newerShipped: [] });
    expect(readFileSync(join(dir, 'one.md'), 'utf8')).toBe(sample('one'));
    expect(Object.keys(JSON.parse(readFileSync(join(dir, '.shipped.json'), 'utf8')))).toEqual(['one.md']);
  });

  test('is a no-op the second time', () => {
    shipped['one.md'] = sample('one');
    installTemplates({ shipped, dir });
    expect(installTemplates({ shipped, dir })).toEqual({ written: [], newerShipped: [] });
  });

  test('replaces an unedited file with a newer shipped text', () => {
    shipped['one.md'] = sample('one');
    installTemplates({ shipped, dir });
    shipped['one.md'] = sample('one', '\nmore text');
    expect(installTemplates({ shipped, dir }).written).toEqual(['one.md']);
    expect(readFileSync(join(dir, 'one.md'), 'utf8')).toContain('more text');
  });

  test('never overwrites a file the user edited, and says a newer one exists', () => {
    shipped['one.md'] = sample('one');
    installTemplates({ shipped, dir });
    writeFileSync(join(dir, 'one.md'), sample('one', '\nmy edit'));
    shipped['one.md'] = sample('one', '\nnewer');
    expect(installTemplates({ shipped, dir })).toEqual({ written: [], newerShipped: ['one.md'] });
    expect(readFileSync(join(dir, 'one.md'), 'utf8')).toContain('my edit');
    writeIndex(dir, ['one.md']);
    expect(readFileSync(join(dir, 'INDEX.md'), 'utf8')).toContain('- one: the one team (a newer shipped version exists)');
  });

  test('a file the user deleted stays deleted', () => {
    shipped['one.md'] = sample('one');
    installTemplates({ shipped, dir });
    rmSync(join(dir, 'one.md'));
    expect(installTemplates({ shipped, dir }).written).toEqual([]);
    expect(existsSync(join(dir, 'one.md'))).toBe(false);
  });

  test('a file of the user\'s with the same name is kept and not recorded', () => {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'one.md'), sample('mine'));
    shipped['one.md'] = sample('one');
    expect(installTemplates({ shipped, dir }).written).toEqual([]);
    expect(readFileSync(join(dir, 'one.md'), 'utf8')).toBe(sample('mine'));
  });

  test('without samples it writes nothing', () => {
    expect(installTemplates({ shipped: {}, dir })).toEqual({ written: [], newerShipped: [] });
    expect(readdirSync(dir)).toEqual([]);
  });

  test('the packaged samples are the files of templates/', () => {
    const files = readdirSync(fileURLToPath(new URL('../../templates', import.meta.url))).filter(f => f.endsWith('.md')).sort();
    expect(Object.keys(SHIPPED_TEMPLATES).sort()).toEqual(files);
    for (const file of files) expect(SHIPPED_TEMPLATES[file]).toBe(readFileSync(fileURLToPath(new URL(`../../templates/${file}`, import.meta.url)), 'utf8'));
  });

  test('the packaged samples install', () => {
    const result = installTemplates({ dir });
    expect(result.written.sort()).toEqual(['feature-team.md', 'full-team.md', 'research-pair.md', 'solo-review.md']);
    writeIndex(dir);
    const index = readFileSync(join(dir, 'INDEX.md'), 'utf8');
    for (const name of ['full-team', 'solo-review', 'research-pair', 'feature-team']) expect(index).toContain(`- ${name}: `);
  });
});

describe('setUpTemplates', () => {
  test('installs the samples and the index, and returns instead of throwing', () => {
    expect(setUpTemplates(dir)).toEqual({});
    expect(readdirSync(dir)).toContain('INDEX.md');
    expect(readdirSync(dir)).toContain('feature-team.md');
    writeFileSync(join(root, 'file'), 'x');
    expect(setUpTemplates(join(root, 'file', 'under-a-file')).error).toBeTruthy();
  });
});

describe('INDEX.md', () => {
  test('lists valid templates by name and flags the broken ones; ignores files without a name', () => {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'good.md'), sample('good'));
    writeFileSync(join(dir, 'broken.md'), `---\nformat: 1\nname: broken\napproval: approve-all\n---\n## a\n`);
    writeFileSync(join(dir, 'notes.md'), '# my notes\n');
    writeIndex(dir);
    const index = readFileSync(join(dir, 'INDEX.md'), 'utf8');
    expect(index).toContain('- good: the good team');
    expect(index).toContain('- broken.md: line 6: member "a" has no role');
    expect(index).not.toContain('notes');
    expect(templateNames(dir)).toEqual(['good']);
  });
});

describe('loadTemplate', () => {
  beforeEach(() => {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'file-name.md'), sample('the-name'));
  });

  test('finds a template by name or by file name', () => {
    expect(loadTemplate('the-name', dir).template.name).toBe('the-name');
    expect(loadTemplate('file-name', dir).template.name).toBe('the-name');
    expect(loadTemplate('file-name.md', dir).text).toBe(sample('the-name'));
  });

  test('an unknown name lists the available ones', () => {
    expect(() => loadTemplate('nope', dir)).toThrow(/Unknown team template "nope"\. Available: the-name/);
  });

  test('a path reads a draft, with the installed template of the same name as its base', () => {
    const draft = join(root, 'draft.md');
    writeFileSync(draft, sample('the-name', '\nmodel: claude-opus-4-5'));
    const loaded = loadTemplate(draft, dir);
    expect(loaded.template.members[0].model).toBe('claude-opus-4-5');
    expect(loaded.base?.members[0].model).toBeUndefined();
  });

  test('an invalid draft fails with its errors, a missing path with its path', () => {
    const draft = join(root, 'bad.md');
    writeFileSync(draft, `---\nformat: 1\nname: bad\napproval: approve-all\n---\n## a\n`);
    expect(() => loadTemplate(draft, dir)).toThrow(/bad\.md is not a valid team template:\nline 6: member "a" has no role/);
    expect(() => loadTemplate(join(root, 'none.md'), dir)).toThrow(/no such file/);
  });

  test('the folder listing stays clean', () => {
    writeIndex(dir);
    expect(readdirSync(dir).sort()).toEqual(['INDEX.md', 'file-name.md']);
  });
});
