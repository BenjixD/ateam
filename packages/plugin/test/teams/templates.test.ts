import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { BUILTIN_TEMPLATES } from '../../server/teams/builtin';
import { copyTemplate, findTemplate, listTemplates, loadTemplate, setUpTemplates, templateNames, templatesDir, writeIndex } from '../../server/teams/templates';

const sample = (name: string, extra = '') => `---\nformat: 1\nname: ${name}\ndescription: the ${name} team\napproval: approve-all\n---\n## a\nrole: does a${extra}\n`;

let root: string;
let dir: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'agent-teams-templates-'));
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

describe('built-in templates', () => {
  test('the built-ins are the files of templates/', () => {
    const files = readdirSync(fileURLToPath(new URL('../../templates', import.meta.url))).filter(f => f.endsWith('.md')).sort();
    expect(Object.keys(BUILTIN_TEMPLATES).sort()).toEqual(files);
    for (const file of files) expect(BUILTIN_TEMPLATES[file]).toBe(readFileSync(fileURLToPath(new URL(`../../templates/${file}`, import.meta.url)), 'utf8'));
  });

  test('they carry no environment-specific pins or references to files that are not shipped', () => {
    for (const text of Object.values(BUILTIN_TEMPLATES)) {
      expect(text).not.toMatch(/^(model|agent):/m);
      expect(text).not.toMatch(/iterm-project-status|watcher\.md|gpt-5/);
    }
  });

  test('all of them are valid and listed without any file in the user folder', () => {
    expect(templateNames(dir)).toEqual(['feature-team', 'full-team', 'research-pair', 'solo-review']);
    expect(listTemplates(dir).found.every(f => f.source === 'built-in')).toBe(true);
    expect(loadTemplate('solo-review', dir).template.name).toBe('solo-review');
  });

  test('a user file of the same name overrides the built-in, another name adds to them', () => {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'mine.md'), sample('one', '\nmodel: m1'));
    writeFileSync(join(dir, 'extra.md'), sample('extra'));
    const found = listTemplates(dir, { 'one.md': sample('one'), 'two.md': sample('two') }).found;
    expect(found.map(f => [f.template.name, f.source])).toEqual([['extra', 'yours'], ['one', 'yours, overrides built-in'], ['two', 'built-in']]);
    expect(loadTemplate('one', dir, { 'one.md': sample('one') }).template.members[0].model).toBe('m1');
  });
});

describe('an invalid user template with a built-in name', () => {
  const builtin = { 'one.md': sample('one') };
  beforeEach(() => {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'one.md'), `---\nformat: 1\nname: one\napproval: approve-all\n---\n## a\n`);
  });

  test('shadows the built-in: it is not found, and asking for it reports the error', () => {
    expect(templateNames(dir, builtin)).toEqual([]);
    expect(() => loadTemplate('one', dir, builtin)).toThrow(/Your template one\.md .*"one".* is not valid: line 6: member "a" has no role/);
    expect(() => findTemplate('one.md', dir, builtin)).toThrow(/is not valid/);
  });

  test('the index flags it instead of listing the built-in', () => {
    writeIndex(dir, builtin);
    const index = readFileSync(join(dir, 'INDEX.md'), 'utf8');
    expect(index).not.toContain('- one: ');
    expect(index).toContain('- one.md: line 6: member "a" has no role');
  });

  test('copy fails the same way', () => {
    expect(() => copyTemplate('one', { dir, builtin, to: join(root, 'd') })).toThrow(/is not valid/);
  });
});

describe('an invalid user template with CRLF line endings', () => {
  test('still shadows the built-in: the name is read without the carriage return', () => {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'one.md'), `---\nformat: 1\nname: one\napproval: approve-all\n---\n## a\n`.replace(/\n/g, '\r\n'));
    const builtin = { 'one.md': sample('one') };
    expect(templateNames(dir, builtin)).toEqual([]);
    expect(listTemplates(dir, builtin).shadowing.map(s => s.name)).toEqual(['one']);
    expect(() => loadTemplate('one', dir, builtin)).toThrow(/is not valid/);
  });

  test('the index says to pass a name when starting or adopting a team', () => {
    writeIndex(dir, {});
    expect(readFileSync(join(dir, 'INDEX.md'), 'utf8')).toContain('Pass a template name when you start or adopt a team');
  });
});

describe('setUpTemplates', () => {
  test('writes the index, even for an empty user folder, and returns instead of throwing', () => {
    expect(setUpTemplates(dir)).toEqual({});
    expect(readdirSync(dir)).toEqual(['INDEX.md']);
    const index = readFileSync(join(dir, 'INDEX.md'), 'utf8');
    for (const name of ['full-team', 'solo-review', 'research-pair', 'feature-team']) expect(index).toContain(`- ${name}: `);
    expect(index).toContain('[built-in]');
    writeFileSync(join(root, 'file'), 'x');
    expect(setUpTemplates(join(root, 'file', 'under-a-file')).error).toBeTruthy();
  });

  test('removes the unedited copies an older version installed, and keeps the edited ones as overrides', () => {
    mkdirSync(dir, { recursive: true });
    const hash = (t: string) => createHash('sha256').update(t).digest('hex');
    const builtin = { 'one.md': sample('one'), 'two.md': sample('two') };
    writeFileSync(join(dir, 'one.md'), sample('one', '\nold text'));
    writeFileSync(join(dir, 'two.md'), sample('two', '\nmy edit'));
    writeFileSync(join(dir, '.shipped.json'), JSON.stringify({ 'one.md': hash(sample('one', '\nold text')), 'two.md': hash(sample('two')), '../x.md': 'h' }));
    expect(setUpTemplates(dir, builtin)).toEqual({});
    expect(readdirSync(dir).sort()).toEqual(['INDEX.md', 'two.md']);
    expect(readFileSync(join(dir, 'INDEX.md'), 'utf8')).toContain('- one: the one team [built-in]');
    expect(readFileSync(join(dir, 'INDEX.md'), 'utf8')).toContain('- two: the two team [yours, overrides built-in]');
  });
});

describe('INDEX.md', () => {
  test('lists valid templates by name and flags the broken ones; ignores files without a name', () => {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'good.md'), sample('good'));
    writeFileSync(join(dir, 'broken.md'), `---\nformat: 1\nname: broken\napproval: approve-all\n---\n## a\n`);
    writeFileSync(join(dir, 'notes.md'), '# my notes\n');
    writeIndex(dir, {});
    const index = readFileSync(join(dir, 'INDEX.md'), 'utf8');
    expect(index).toContain('- good: the good team [yours]');
    expect(index).toContain('- broken.md: line 6: member "a" has no role');
    expect(index).not.toContain('notes');
    expect(templateNames(dir, {})).toEqual(['good']);
  });

  test('says how to read and copy a template', () => {
    writeIndex(dir, {});
    expect(readFileSync(join(dir, 'INDEX.md'), 'utf8')).toMatch(/agent-teams templates show[\s\S]*agent-teams templates copy/);
  });
});

describe('copyTemplate', () => {
  test('copies a built-in into the user folder by default, where it then overrides the built-in', () => {
    const target = copyTemplate('solo-review', { dir });
    expect(target).toBe(join(dir, 'solo-review.md'));
    expect(readFileSync(target, 'utf8')).toBe(BUILTIN_TEMPLATES['solo-review.md']);
    expect(listTemplates(dir).found.find(f => f.template.name === 'solo-review')?.source).toBe('yours, overrides built-in');
  });

  test('copies to another folder, creating it', () => {
    const to = join(root, 'drafts', 'x');
    expect(copyTemplate('solo-review', { dir, to })).toBe(join(to, 'solo-review.md'));
    expect(existsSync(join(dir, 'solo-review.md'))).toBe(false);
  });

  test('does not replace a file unless forced, and an unknown name fails', () => {
    copyTemplate('solo-review', { dir });
    const to = join(root, 'drafts');
    copyTemplate('solo-review', { dir, to });
    writeFileSync(join(to, 'solo-review.md'), 'my edit');
    expect(() => copyTemplate('solo-review', { dir, to })).toThrow(/exists already/);
    expect(readFileSync(join(to, 'solo-review.md'), 'utf8')).toBe('my edit');
    copyTemplate('solo-review', { dir, to, force: true });
    expect(readFileSync(join(to, 'solo-review.md'), 'utf8')).toBe(BUILTIN_TEMPLATES['solo-review.md']);
    expect(() => copyTemplate('nope', { dir })).toThrow(/Unknown team template "nope"/);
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
    expect(() => loadTemplate('nope', dir)).toThrow(/Unknown team template "nope"\. Available: .*the-name/);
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
