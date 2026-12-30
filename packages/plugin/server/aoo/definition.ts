// The definitions of always-on orchestrators (what every one of them gets, the missed-run catch-up included, is in `jobs.ts`, not here): a folder with an `aoo.json` that says what installing it adds to the machine, from a
// closed list of steps (a definition is data: it cannot run anything of its own). The built-in ones live in `aoo/` of the plugin; yours in
// `~/.agent-teams/aoo/<name>/` (yours wins over a built-in of the same name; a folder whose name starts with `_` is not a definition, `_template` is the one to copy). `ateam aoo install <name>` reads them.
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { agentTeamsHome } from '../shared';
import { cronProblem } from './schedules';

const DEFINITION_FILE = 'aoo.json';

export type Step =
  /** The launchd job of `ateam autostart` (macOS): brings Paseo and the opencode server up, reopens the always-on orchestrators. */
  | { type: 'launchd' }
  /** Turns the PR gate on: a model-free check that tells the inbox when a pull request changed (needs `gh`). */
  | { type: 'gate'; gate: 'pr' }
  /** Marks the team (`--team`) always-on: daily budget, retire keep, external ask. `compact: false` opts out of compaction at idle; `compactAt` is the context size (tokens) above which it happens (default 60000). */
  | { type: 'always-on'; budget?: number; budgetCounts?: 'autonomous' | 'all'; compact?: boolean; compactAt?: number }
  /** Writes `file` in the team's folder from `json` (a setting is `"{{name}}"`); a file that is already there is left as it is. */
  | { type: 'team-file'; file: string; json: unknown }
  /** Copies `file` of the definition into the user's templates folder, so `team start <name>` finds it. */
  | { type: 'template'; file: string }
  /**
   * A schedule that wakes the team's orchestrator (G19), declared here and created in Paseo by install, brought up to date by a second install and deleted by
   * uninstall. `cron` is a cron expression, or `"{{setting}}"`; with `optIn` the schedule exists only when that setting is given (`--set sweep="0 * * * *"`):
   * a model turn on a clock costs money, so a definition that wants one offers it and does not turn it on. The PR gate is the free way to wake a watcher.
   */
  | { type: 'schedule'; name: string; cron: string; timezone?: string; prompt: string; optIn?: boolean };

export interface Setting {
  description: string;
  type: 'string' | 'list';
  required?: boolean;
}

export interface Definition {
  name: string;
  description: string;
  requires: string[];
  settings: Record<string, Setting>;
  steps: Step[];
  /** What to tell the user when install had to leave a step for later (it waits for a team). */
  next?: string;
  /** The folder of the definition (a template step reads its files from here). */
  dir: string;
  source: 'built-in' | 'yours';
}

const NAME = /^[a-z][a-z0-9-]{0,40}$/;
const FILE = /^[A-Za-z0-9][\w.-]*$/;
/** Files of a team's folder a definition may never write: the plugin's own. */
const RESERVED = new Set(['team.json', 'TEAM.md', 'PROJECT.md', 'STATE.md', 'HISTORY.md', 'state.json', 'metrics.jsonl', 'events.jsonl', 'orchestrator-tools.json', 'budget.json', 'pr-gate.json', 'repair.lock', 'helper.lock']);

export const stepKey = (step: Step): string =>
  step.type === 'gate' ? `gate:${step.gate}` : step.type === 'team-file' || step.type === 'template' ? `${step.type}:${step.file}` : step.type === 'schedule' ? `schedule:${step.name}` : step.type;

/** The setting a schedule's cron names (`"{{sweep}}"`), if it names one. */
export const cronSetting = (cron: string): string | undefined => /^\{\{(\w+)\}\}$/.exec(cron)?.[1];

/** The problem with a parsed `aoo.json`, or undefined when it is a valid definition. */
export function parseDefinition(raw: unknown, dir: string, source: Definition['source']): Definition | string {
  if (!raw || typeof raw !== 'object') return 'it is not a JSON object';
  const r = raw as Record<string, unknown>;
  if (typeof r.name !== 'string' || !NAME.test(r.name)) return '"name" must be lowercase letters, digits and dashes, starting with a letter';
  if (typeof r.description !== 'string' || !r.description.trim()) return '"description" is missing';
  const requires = r.requires === undefined ? [] : r.requires;
  if (!Array.isArray(requires) || requires.some(x => typeof x !== 'string' || !NAME.test(x))) return '"requires" must be a list of definition names';
  const settings: Record<string, Setting> = {};
  for (const [key, value] of Object.entries((r.settings ?? {}) as Record<string, unknown>)) {
    const s = value as Partial<Setting> | null;
    if (!/^[a-z][A-Za-z0-9]*$/.test(key) || !s || typeof s.description !== 'string' || (s.type !== 'string' && s.type !== 'list')) return `setting "${key}" needs a description and a type (string or list)`;
    settings[key] = { description: s.description, type: s.type, ...(s.required ? { required: true } : {}) };
  }
  if (!Array.isArray(r.steps) || !r.steps.length) return '"steps" must be a list with at least one step';
  const steps: Step[] = [];
  for (const [i, value] of (r.steps as unknown[]).entries()) {
    const s = value as Record<string, unknown> | null;
    const at = `step ${i + 1}`;
    if (!s || typeof s !== 'object') return `${at} is not an object`;
    switch (s.type) {
      case 'launchd':
        steps.push({ type: 'launchd' });
        break;
      case 'gate':
        if (s.gate !== 'pr') return `${at}: the only gate is "pr"`;
        steps.push({ type: 'gate', gate: 'pr' });
        break;
      case 'always-on':
        if (s.budget !== undefined && !(typeof s.budget === 'number' && s.budget > 0)) return `${at}: "budget" must be a number of dollars above 0`;
        if (s.budgetCounts !== undefined && s.budgetCounts !== 'autonomous' && s.budgetCounts !== 'all') return `${at}: "budgetCounts" is autonomous or all`;
        if (s.compact !== undefined && typeof s.compact !== 'boolean') return `${at}: "compact" is true or false`;
        if (s.compactAt !== undefined && !(typeof s.compactAt === 'number' && Number.isFinite(s.compactAt) && s.compactAt > 0)) return `${at}: "compactAt" must be a number of tokens above 0`;
        steps.push({ type: 'always-on', ...(s.budget !== undefined ? { budget: s.budget as number } : {}), ...(s.budgetCounts ? { budgetCounts: s.budgetCounts as 'autonomous' | 'all' } : {}), ...(s.compact !== undefined ? { compact: s.compact as boolean } : {}), ...(s.compactAt !== undefined ? { compactAt: s.compactAt as number } : {}) });
        break;
      case 'team-file':
        if (typeof s.file !== 'string' || !FILE.test(s.file) || RESERVED.has(s.file)) return `${at}: "file" must be a plain file name that is not one of the plugin's own (${[...RESERVED].slice(0, 4).join(', ')}, ...)`;
        if (s.json === undefined) return `${at}: "json" is missing`;
        for (const used of JSON.stringify(s.json).matchAll(/\{\{(\w+)\}\}/g)) if (!settings[used[1]!]) return `${at}: {{${used[1]}}} is not a setting`;
        steps.push({ type: 'team-file', file: s.file, json: s.json });
        break;
      case 'template':
        if (typeof s.file !== 'string' || !FILE.test(s.file) || !s.file.endsWith('.md')) return `${at}: "file" must be a plain .md file name`;
        if (!existsSync(join(dir, s.file))) return `${at}: ${s.file} is not in the definition's folder`;
        steps.push({ type: 'template', file: s.file });
        break;
      case 'schedule': {
        if (typeof s.name !== 'string' || !/^[a-z][a-z0-9-]{0,30}$/.test(s.name)) return `${at}: "name" must be lowercase letters, digits and dashes, starting with a letter`;
        if (typeof s.cron !== 'string' || !s.cron.trim()) return `${at}: "cron" is missing (a cron expression, or "{{setting}}")`;
        if (typeof s.prompt !== 'string' || !s.prompt.trim()) return `${at}: "prompt" is missing: what the wake-up tells the orchestrator`;
        if (s.timezone !== undefined && typeof s.timezone !== 'string') return `${at}: "timezone" must be an IANA time zone`;
        if (s.optIn !== undefined && typeof s.optIn !== 'boolean') return `${at}: "optIn" is true or false`;
        const setting = cronSetting(s.cron.trim());
        if (setting && !settings[setting]) return `${at}: {{${setting}}} is not a setting`;
        if (s.optIn && !setting) return `${at}: an opt-in schedule takes its cron from a setting ("cron": "{{name}}"), which the user gives to turn it on`;
        const problem = setting ? (s.timezone ? cronProblem('* * * * *', s.timezone) : undefined) : cronProblem(s.cron.trim(), s.timezone as string | undefined);
        if (problem) return `${at}: ${problem}`;
        steps.push({ type: 'schedule', name: s.name, cron: s.cron.trim(), ...(s.timezone ? { timezone: s.timezone } : {}), prompt: s.prompt.trim(), ...(s.optIn ? { optIn: true } : {}) });
        break;
      }
      default:
        return `${at}: unknown step type "${String(s.type)}" (launchd, gate, always-on, team-file, template, schedule)`;
    }
  }
  const keys = steps.map(stepKey);
  if (new Set(keys).size !== keys.length) return 'two steps do the same thing';
  return { name: r.name, description: r.description.trim(), requires: requires as string[], settings, steps, ...(typeof r.next === 'string' && r.next.trim() ? { next: r.next.trim() } : {}), dir, source };
}

/** The plugin's own `aoo/` folder: next to `server/` in a checkout, next to `dist/` when the CLI bundle runs. */
export function builtinDefinitionsDir(env: NodeJS.ProcessEnv = process.env): string | undefined {
  if (env.AGENT_TEAMS_AOO_DIR?.trim()) return resolve(env.AGENT_TEAMS_AOO_DIR);
  let here: string;
  try {
    here = dirname(fileURLToPath(import.meta.url));
  } catch {
    return undefined;
  }
  return [join(here, '..', '..', 'aoo'), join(here, '..', 'aoo')].find(dir => existsSync(join(dir, 'README.md')));
}

export const userDefinitionsDir = (env: NodeJS.ProcessEnv = process.env): string => join(agentTeamsHome(env), 'aoo');

interface Found {
  definitions: Definition[];
  /** A folder with an `aoo.json` that is not valid, with the reason: shown, never installed. */
  problems: string[];
}

function readFolder(root: string | undefined, source: Definition['source']): Found {
  const out: Found = { definitions: [], problems: [] };
  if (!root || !existsSync(root)) return out;
  for (const entry of readdirSync(root).sort()) {
    const dir = join(root, entry);
    const file = join(dir, DEFINITION_FILE);
    if (entry.startsWith('.') || entry.startsWith('_') || !statSync(dir).isDirectory() || !existsSync(file)) continue;
    let raw: unknown;
    try {
      raw = JSON.parse(readFileSync(file, 'utf8'));
    } catch (error) {
      out.problems.push(`${file}: not valid JSON (${(error as Error).message})`);
      continue;
    }
    const parsed = parseDefinition(raw, dir, source);
    if (typeof parsed === 'string') out.problems.push(`${file}: ${parsed}`);
    else if (parsed.name !== entry && source === 'built-in') out.problems.push(`${file}: the name "${parsed.name}" is not the folder's name`);
    else out.definitions.push(parsed);
  }
  return out;
}

/** Every definition (the user's folder wins over a built-in of the same name), and the folders that are not valid ones. */
export function findDefinitions(env: NodeJS.ProcessEnv = process.env): Found {
  const mine = readFolder(userDefinitionsDir(env), 'yours');
  const builtin = readFolder(builtinDefinitionsDir(env), 'built-in');
  const names = new Set(mine.definitions.map(d => d.name));
  return { definitions: [...mine.definitions, ...builtin.definitions.filter(d => !names.has(d.name))].sort((a, b) => a.name.localeCompare(b.name)), problems: [...mine.problems, ...builtin.problems] };
}

/** The definition and what it requires, requirements first; or the reason it cannot be resolved. */
export function resolveChain(name: string, all: Definition[]): Definition[] | string {
  const byName = new Map(all.map(d => [d.name, d]));
  const out: Definition[] = [];
  const visit = (current: string, trail: string[]): string | undefined => {
    if (out.some(d => d.name === current)) return undefined;
    if (trail.includes(current)) return `${[...trail, current].join(' -> ')} requires itself`;
    const def = byName.get(current);
    if (!def) return trail.length ? `${trail[trail.length - 1]} requires "${current}", which is not a definition` : `No definition "${current}". See \`ateam aoo available\`.`;
    for (const need of def.requires) {
      const problem = visit(need, [...trail, current]);
      if (problem) return problem;
    }
    out.push(def);
    return undefined;
  };
  return visit(name, []) ?? out;
}
