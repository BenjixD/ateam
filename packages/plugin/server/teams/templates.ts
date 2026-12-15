// The built-in templates and the user's folder that overrides them by name, the INDEX.md the orchestrator reads, finding a template by name or path, and copying one out.
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { configDir, expandHome, writeFileAtomic } from '../shared';
import { parseTemplate, type Template } from './format';
import { BUILTIN_TEMPLATES } from './builtin';

const LEGACY_MANIFEST = '.shipped.json';
const INDEX = 'INDEX.md';

/**
 * `~/.config/agent-teams/templates` (`$XDG_CONFIG_HOME` honoured): the user's own templates, which override the built-in ones by name. The plugin setting
 * `templatesFolder` replaces it when it is set (`override`).
 */
export function templatesDir(env: NodeJS.ProcessEnv = process.env, override?: string): string {
  const folder = override?.trim();
  return folder ? resolve(expandHome(folder)) : join(configDir(env), 'templates');
}

/** The templates the plugin has built in: file name to text. Generated from `templates/` into `builtin.ts` (`npm run gen:templates`). */
export type BuiltinTemplates = Readonly<Record<string, string>>;

export type TemplateSource = 'built-in' | 'yours' | 'yours, overrides built-in';

const sha = (text: string) => createHash('sha256').update(text).digest('hex');

function templateFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter(f => f.endsWith('.md') && f !== INDEX && !f.startsWith('.')).sort();
}

/**
 * Before the templates were built in, the plugin copied them into the user's folder and recorded their hashes in
 * `.shipped.json`. A copy that still has its recorded hash was never edited and is only a stale built-in: remove it.
 * An edited copy stays and now overrides the built-in of the same name. Returns the files removed.
 */
function removeLegacyCopies(dir: string): string[] {
  const manifestFile = join(dir, LEGACY_MANIFEST);
  if (!existsSync(manifestFile)) return [];
  const removed: string[] = [];
  try {
    const manifest = JSON.parse(readFileSync(manifestFile, 'utf8')) as Record<string, unknown>;
    for (const [file, hash] of Object.entries(manifest ?? {})) {
      const target = join(dir, file);
      if (typeof hash !== 'string' || basename(file) !== file || !existsSync(target)) continue;
      if (sha(readFileSync(target, 'utf8')) !== hash) continue;
      rmSync(target);
      removed.push(file);
    }
    rmSync(manifestFile);
  } catch {
    // An unreadable manifest is left alone; its files stay as the user's.
  }
  return removed;
}

export interface TemplateEntry {
  file: string;
  template: Template;
  text: string;
  source: TemplateSource;
}

/** Every valid template (the user's folder wins over the built-in of the same name), and a line for each file of the folder that is not one. */
export function listTemplates(dir: string = templatesDir(), builtin: BuiltinTemplates = BUILTIN_TEMPLATES): { found: TemplateEntry[]; problems: string[] } {
  const byName = new Map<string, TemplateEntry>();
  for (const file of Object.keys(builtin).sort()) {
    const parsed = parseTemplate(builtin[file]);
    if (parsed.template) byName.set(parsed.template.name, { file, template: parsed.template, text: builtin[file], source: 'built-in' });
  }
  const problems: string[] = [];
  for (const file of templateFiles(dir)) {
    const text = readFileSync(join(dir, file), 'utf8');
    const parsed = parseTemplate(text);
    if (parsed.template) byName.set(parsed.template.name, { file, template: parsed.template, text, source: byName.has(parsed.template.name) ? 'yours, overrides built-in' : 'yours' });
    else if (/^name:/m.test(text)) problems.push(`${file}: ${parsed.errors[0]}`);
  }
  return { found: [...byName.values()].sort((a, b) => a.template.name.localeCompare(b.template.name)), problems };
}

/** The names of the valid templates, built-in and the user's. */
export function templateNames(dir: string = templatesDir(), builtin: BuiltinTemplates = BUILTIN_TEMPLATES): string[] {
  return listTemplates(dir, builtin).found.map(f => f.template.name);
}

/** Writes INDEX.md: one `name: description` line per valid template, so the orchestrator reads one file. */
export function writeIndex(dir: string = templatesDir(), builtin: BuiltinTemplates = BUILTIN_TEMPLATES): void {
  const { found, problems } = listTemplates(dir, builtin);
  const lines = [
    '# Team templates',
    '',
    'Generated; do not edit. Pass a name to `team start`. Built-in templates ship with the plugin; a file of the same `name` in this folder overrides one.',
    'Read one with `agent-teams templates show <name>`. Adapt a copy in a drafts folder, never these files: `agent-teams templates copy <name> --to <folder>`.',
    '',
    ...found.map(f => `- ${f.template.name}: ${f.template.description || '(no description)'} [${f.source}]`),
    ...(found.length ? [] : ['_No templates yet._']),
    ...(problems.length ? ['', 'Not usable:', ...problems.map(p => `- ${p}`)] : []),
    '',
  ];
  writeFileAtomic(join(dir, INDEX), lines.join('\n'));
}

/** Plugin start: drops stale copies of old built-ins and rewrites INDEX.md. Never throws; returns the problem instead. */
export function setUpTemplates(dir: string = templatesDir(), builtin: BuiltinTemplates = BUILTIN_TEMPLATES): { error?: string } {
  try {
    mkdirSync(dir, { recursive: true });
    removeLegacyCopies(dir);
    writeIndex(dir, builtin);
    return {};
  } catch (error) {
    return { error: (error as Error).message };
  }
}

export interface LoadedTemplate {
  template: Template;
  /** The file's text, copied into the project. */
  text: string;
  /** The installed template of the same name when `team` was a draft path: what the draft changed is measured against it. */
  base?: Template;
}

/** A name, a file name or a path. A path (has a `/` or starts with `~` or `.`) is read as given. */
export function loadTemplate(team: string, dir: string = templatesDir(), builtin: BuiltinTemplates = BUILTIN_TEMPLATES): LoadedTemplate {
  const wanted = team.trim();
  if (!wanted) throw new Error('team is empty');
  const { found } = listTemplates(dir, builtin);
  if (/[\\/]/.test(wanted) || /^[~.]/.test(wanted)) {
    const file = resolve(expandHome(wanted));
    if (!existsSync(file) || !statSync(file).isFile()) throw new Error(`team: no such file ${file}`);
    const text = readFileSync(file, 'utf8');
    const parsed = parseTemplate(text);
    if (!parsed.template) throw new Error(`${basename(file)} is not a valid team template:\n${parsed.errors.join('\n')}`);
    return { template: parsed.template, text, base: found.find(f => f.template.name === parsed.template!.name)?.template };
  }
  const hit = findTemplate(wanted, dir, builtin);
  return { template: hit.template, text: hit.text };
}

/** The template called `name` (or by file name): the user's if the folder has one, else the built-in. */
export function findTemplate(name: string, dir: string = templatesDir(), builtin: BuiltinTemplates = BUILTIN_TEMPLATES): TemplateEntry {
  const wanted = name.trim();
  const { found } = listTemplates(dir, builtin);
  const hit = found.find(f => f.template.name === wanted) ?? found.find(f => f.file === wanted || f.file === `${wanted}.md`);
  if (!hit) throw new Error(`Unknown team template "${wanted}". Available: ${found.length ? found.map(f => f.template.name).join(', ') : 'none'} (built-in, and in ${dir}).`);
  return hit;
}

/**
 * `templates copy`: writes a template's file into `to` (default: the user's folder, where it overrides the
 * built-in of the same name). Refuses to replace a file unless `force`. Returns the path written.
 */
export function copyTemplate(name: string, options: { to?: string; force?: boolean; dir?: string; builtin?: BuiltinTemplates } = {}): string {
  const dir = options.dir ?? templatesDir();
  const hit = findTemplate(name, dir, options.builtin);
  const to = resolve(expandHome(options.to ?? dir));
  const target = join(to, hit.file);
  if (!options.force && existsSync(target)) throw new Error(`${target} exists already (--force replaces it).`);
  mkdirSync(to, { recursive: true });
  writeFileSync(target, hit.text);
  return target;
}
