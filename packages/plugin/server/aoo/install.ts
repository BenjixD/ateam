// `ateam aoo install <name>` and `aoo uninstall <name>`: what an always-on definition adds to the machine, and the undoing of it.
// Install shows the plan and needs the user's yes (`--yes`, or a prompt on a terminal) before it changes anything; it records what it added and
// what was already there. Uninstall undoes exactly what was added (never a team, never a file the user edited since) and leaves the rest.
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { launchAgentsDir, plistPath } from '../autostart/plist';
import type { Team } from '../model/types';
import { membersRefusal, modelRefusal, readAllowedModels } from '../models';
import { writeFileAtomic } from '../shared';
import type { ScheduleAdmin, ScheduleRecord } from '../inbox/scheduleCatchUp';
import { isAlwaysOn, markAlwaysOn, unmarkAlwaysOn } from '../team/alwaysOn';
import { TeamStore } from '../team/store';
import { parseTemplate } from '../teams/format';
import { templatesDir } from '../teams/templates';
import { cronSetting, type Definition, findDefinitions, resolveChain, type Step, stepKey } from './definition';
import { loadRegistry } from './legacy';
import { hasItem, type Installed, type Item, type Registry, writeRegistry } from './registry';
import { cronProblem, describeEstimate, estimateSchedule } from './schedules';

/** The entry that holds what uninstall left in place and that nothing else owns (the PR gate that was on before it was recorded): `aoo uninstall kept` lets it go. */
const KEPT = 'kept';

export interface Result {
  code: number;
  out?: string;
  err?: string;
  json?: unknown;
}

/** The launchd job, behind a small interface (the real one is `autostart install` and `uninstall`). */
export interface Launchd {
  present(): boolean;
  run(action: 'install' | 'uninstall'): Promise<{ ok: boolean; text: string }>;
}

export interface InstallContext {
  env: NodeJS.ProcessEnv;
  store: TeamStore;
  launchd: Launchd;
  /** The team named `name`, among the teams that have not ended. */
  findTeam: (name: string) => { team: Team } | { error: string };
  home?: string;
  now?: () => Date;
  /** Shows the plan and asks the user. Absent: nobody can be asked, and `yes` is needed. */
  confirm?: (lines: string[]) => Promise<boolean>;
  /** A line to add to a finished install when the Mac would sleep on it (aoo/sleep.ts). Absent: none. */
  sleepWarning?: () => Promise<string | undefined>;
  /** Paseo's schedules (a definition's `schedule` step creates, updates and deletes them). Absent: such a step cannot run. */
  schedules?: ScheduleAdmin;
}

interface InstallArgs {
  name: string;
  team?: string;
  /** `key=value`, a list's items separated by commas. */
  set?: string[];
  budget?: number;
  budgetCounts?: 'autonomous' | 'all';
  yes?: boolean;
  dryRun?: boolean;
}

const sha = (text: string): string => createHash('sha256').update(text).digest('hex');
const tilde = (path: string): string => (path.startsWith(homedir()) ? `~${path.slice(homedir().length)}` : path);

type Action = 'add' | 'adopt' | 'done' | 'pending';
interface Planned {
  def: Definition;
  step: Step;
  key: string;
  action: Action;
  text: string;
  /** Said under the plan and again after the install, whatever the action. */
  warn?: string;
  run?: () => Promise<Item>;
}

/** The models of a template's text that do not go through OpenRouter (the orchestrator's and every member's). */
function directModels(source: string): string[] {
  const parsed = parseTemplate(source).template;
  if (!parsed) return [];
  return [...new Set([parsed.orchestratorModel, ...parsed.members.map(m => m.model)].filter((m): m is string => Boolean(m) && !m!.startsWith('openrouter/')))];
}

/**
 * The template that is installed already, when it still runs on a direct provider but the definition's runs on OpenRouter (G7: the direct provider's key
 * was missing on the machine, and every run failed). One this installer wrote and nobody edited is replaced by the definition's, once the user says yes;
 * one that was edited, or that the installer did not write, is left as it is and said so.
 */
function templateDrift(def: Definition, step: Extract<Step, { type: 'template' }>, entry: Installed | undefined, key: string, ctx: InstallContext): Planned | undefined {
  const from = join(def.dir, step.file);
  const to = join(templatesDir(ctx.env), step.file);
  if (!existsSync(to)) return undefined;
  const fresh = readFileSync(from, 'utf8');
  const installed = readFileSync(to, 'utf8');
  if (sha(fresh) === sha(installed) || directModels(fresh).length || !directModels(installed).length) return undefined;
  const direct = directModels(installed).join(', ');
  const base = { def, step, key };
  const item = [...(entry?.added ?? []), ...(entry?.adopted ?? [])].find(i => i.key === key);
  if (item?.sha && item.sha === sha(installed)) {
    // The same allowed-models list as a first install: a template the user's list refuses to start is not put in place of one that starts.
    const parsed = parseTemplate(fresh).template;
    const allowed = readAllowedModels(ctx.env);
    const refused = parsed ? membersRefusal(parsed.members, allowed) ?? modelRefusal(parsed.orchestratorModel, allowed, 'the orchestrator') : undefined;
    if (refused) {
      return { ...base, action: 'done', text: `${key}: already done`, warn: `template: ${tilde(to)} uses ${direct} on a direct provider and is left as it is: the definition's template, which would replace it, uses a model the allowed-models list refuses. ${refused}` };
    }
    return {
      ...base, action: 'add', text: `template: replace ${tilde(to)}, which this install wrote and nobody edited, by the definition's (its models ${direct} are on a direct provider; the definition's go through OpenRouter)`,
      run: async () => {
        // Read again here: the plan was made before the user was asked, and an edit in between is the user's.
        if (!existsSync(to) || sha(readFileSync(to, 'utf8')) !== item.sha) throw new Error(`${tilde(to)} was edited while the install waited for the yes; it is left as it is`);
        writeFileSync(to, fresh);
        return { key, path: to, sha: sha(fresh) };
      },
    };
  }
  const warn = `template: ${tilde(to)} uses ${direct} on a direct provider and is left as it is (${item ? 'it was edited' : 'this install did not write it'}); \`team start ${step.file.replace(/\.md$/, '')} --spawn\` fails where that provider's key is missing. Move its models to openrouter/... or remove the file and install again.`;
  return { ...base, action: item ? 'done' : 'adopt', text: item ? `${key}: already done` : `template: ${tilde(to)} is already there (and differs from the definition's); left as it is`, warn, ...(item ? {} : { run: async () => ({ key, path: to }) }) };
}

function parseSettings(pairs: string[] | undefined, chain: Definition[]): Record<string, string | string[]> | string {
  const known = new Map<string, 'string' | 'list'>();
  for (const def of chain) for (const [key, setting] of Object.entries(def.settings)) known.set(key, setting.type);
  const out: Record<string, string | string[]> = {};
  for (const pair of pairs ?? []) {
    const at = pair.indexOf('=');
    const key = at < 0 ? pair : pair.slice(0, at);
    const value = at < 0 ? '' : pair.slice(at + 1);
    const type = known.get(key);
    if (!type) return `--set ${key}: no definition here has that setting${known.size ? ` (${[...known.keys()].join(', ')})` : ''}`;
    out[key] = type === 'list' ? value.split(',').map(v => v.trim()).filter(Boolean) : value;
  }
  return out;
}

const fill = (json: unknown, values: Record<string, string | string[]>): unknown => {
  if (typeof json === 'string') {
    const whole = /^\{\{(\w+)\}\}$/.exec(json);
    if (whole) return values[whole[1]!] ?? '';
    return json.replace(/\{\{(\w+)\}\}/g, (_, key: string) => String(values[key] ?? ''));
  }
  if (Array.isArray(json)) return json.map(item => fill(item, values));
  if (json && typeof json === 'object') return Object.fromEntries(Object.entries(json).map(([k, v]) => [k, fill(v, values)]));
  return json;
};

const usedSettings = (json: unknown): string[] => [...JSON.stringify(json).matchAll(/\{\{(\w+)\}\}/g)].map(m => m[1]!);

/** What installing `def` would do, step by step, without doing it. Returns an error string for a plan that cannot be made. */
function plan(def: Definition, entry: Installed | undefined, args: InstallArgs, settings: Record<string, string | string[]>, team: Team | undefined, ctx: InstallContext, live: Live): Planned[] | string {
  const out: Planned[] = [];
  for (const step of def.steps) {
    const key = stepKey(step);
    const base = { def, step, key };
    if (step.type === 'template') {
      const drift = templateDrift(def, step, entry, key, ctx);
      if (drift) { out.push(drift); continue; }
    }
    if (step.type === 'schedule') {
      const planned = planSchedule(def, step, entry, settings, team, ctx, live);
      if (typeof planned === 'string') return planned;
      out.push(planned);
      continue;
    }
    if (hasItem(entry, key)) {
      out.push({ ...base, action: 'done', text: `${key}: already done` });
      continue;
    }
    switch (step.type) {
      case 'launchd': {
        const file = plistPath(launchAgentsDir(ctx.home ?? homedir()));
        const present = ctx.launchd.present();
        out.push({
          ...base, action: present ? 'adopt' : 'add',
          text: present ? `launchd: the job is already installed (${tilde(file)}); it is made sure it is loaded and left in place by uninstall` : `launchd: write ${tilde(file)} and load it (at login and every 2 minutes it checks that Paseo and opencode are up and reopens the always-on orchestrators)`,
          run: async () => {
            const result = await ctx.launchd.run('install');
            if (!result.ok) throw new Error(result.text || 'autostart install failed');
            return { key, path: file };
          },
        });
        break;
      }
      case 'gate':
        out.push({ ...base, action: 'add', text: 'gate:pr: turn the PR gate on (a model-free check every 5 minutes that tells the inbox when a pull request changed; nothing is installed on the machine, it needs `gh` logged in)', run: async () => ({ key }) });
        break;
      case 'always-on': {
        if (!team) {
          out.push({ ...base, action: 'pending', text: 'always-on: waits for a team (--team <name>)' });
          break;
        }
        if (isAlwaysOn(team)) {
          out.push({ ...base, action: 'adopt', text: `always-on: ${team.name} is already marked; left as it is` , run: async () => ({ key }) });
          break;
        }
        const budget = args.budget ?? step.budget;
        const counts = args.budgetCounts ?? step.budgetCounts;
        out.push({
          ...base, action: 'add', text: `always-on: mark ${team.name} always-on (${budget !== undefined ? `$${budget}/day` : 'default daily budget'}, retire keep, external ask${step.compact === false ? ', no compaction at idle' : step.compactAt !== undefined ? `, compaction at idle above ${step.compactAt} tokens` : ''})`,
          run: async () => {
            markAlwaysOn(ctx.store, team.id, { ...(budget !== undefined ? { dailyBudget: budget } : {}), ...(counts ? { budgetCounts: counts } : {}), ...(step.compact !== undefined ? { compact: step.compact } : {}), ...(step.compactAt !== undefined ? { compactAt: step.compactAt } : {}), now: (ctx.now ?? (() => new Date()))() });
            return { key };
          },
        });
        break;
      }
      case 'team-file': {
        if (!team) {
          out.push({ ...base, action: 'pending', text: `team-file: ${step.file} waits for a team (--team <name>)` });
          break;
        }
        const file = join(ctx.store.folder(team.id), step.file);
        if (existsSync(file)) {
          out.push({ ...base, action: 'adopt', text: `team-file: ${tilde(file)} is already there; left as it is`, run: async () => ({ key, path: file }) });
          break;
        }
        const missing = usedSettings(step.json).filter(name => def.settings[name]?.required && !(settings[name] && (settings[name] as string | string[]).length));
        if (missing.length) return `${def.name} needs ${missing.map(m => `--set ${m}=<${def.settings[m]!.type === 'list' ? 'a,b' : 'value'}>`).join(' ')}: ${missing.map(m => def.settings[m]!.description).join('; ')}.`;
        const text = JSON.stringify(fill(step.json, settings), null, 2) + '\n';
        out.push({
          ...base, action: 'add', text: `team-file: write ${tilde(file)}`,
          run: async () => {
            writeFileAtomic(file, text);
            return { key, path: file, sha: sha(text) };
          },
        });
        break;
      }
      case 'template': {
        const from = join(def.dir, step.file);
        const parsed = parseTemplate(readFileSync(from, 'utf8')).template;
        if (parsed) {
          const allowed = readAllowedModels(ctx.env);
          const refused = membersRefusal(parsed.members, allowed) ?? modelRefusal(parsed.orchestratorModel, allowed, 'the orchestrator');
          if (refused) return `${def.name} is not installed: its template ${step.file} uses a model the allowed-models list refuses. ${refused}`;
        }
        const to = join(templatesDir(ctx.env), step.file);
        const text = readFileSync(from, 'utf8');
        if (existsSync(to)) {
          const same = sha(readFileSync(to, 'utf8')) === sha(text);
          out.push({ ...base, action: 'adopt', text: `template: ${tilde(to)} is already there${same ? '' : ' (and differs from the definition\'s)'}; left as it is`, run: async () => ({ key, path: to }) });
          break;
        }
        out.push({
          ...base, action: 'add', text: `template: copy ${step.file} to ${tilde(to)} (\`team start ${step.file.replace(/\.md$/, '')} --spawn\` finds it)`,
          run: async () => {
            mkdirSync(templatesDir(ctx.env), { recursive: true });
            writeFileSync(to, text, { flag: 'wx' });
            return { key, path: to, sha: sha(text) };
          },
        });
        break;
      }
    }
  }
  return out;
}

/** What Paseo holds now (undefined: it could not be asked, and `why` says so). */
type Live = { schedules: ScheduleRecord[] } | { why: string } | undefined;

const promptSha = (prompt: string): string => sha(prompt);
export const scheduleName = (def: Definition, step: Extract<Step, { type: 'schedule' }>): string => `${def.name}-${step.name}`;

/**
 * A declared schedule (G19), made, brought up to date or left: nothing when it is as declared and Paseo has it; created when it is new or was deleted
 * since; updated when its cron, time zone or prompt changed. An opt-in one that no setting turns on is not made (and one that was made earlier stays until uninstall).
 */
function planSchedule(def: Definition, step: Extract<Step, { type: 'schedule' }>, entry: Installed | undefined, settings: Record<string, string | string[]>, team: Team | undefined, ctx: InstallContext, live: Live): Planned | string {
  const key = stepKey(step);
  const base = { def, step, key };
  const setting = cronSetting(step.cron);
  const given = setting ? String(settings[setting] ?? '').trim() : step.cron;
  const item = (entry?.added ?? []).find(i => i.key === key);
  if (!given) {
    const text = `${key}: not turned on (a model turn on a clock costs money; \`--set ${setting}="<cron>"\` turns it on, the PR gate wakes the orchestrator without one)${item ? '; the one made earlier stays until uninstall' : ''}`;
    return { ...base, action: 'done', text };
  }
  const problem = cronProblem(given, step.timezone);
  if (problem) return `${def.name}: schedule ${step.name}: ${problem}`;
  if (!team) return { ...base, action: 'pending', text: `${key}: waits for a team (--team <name>)` };
  const agentId = team.orchestrator?.agentId;
  if (!agentId) return `${team.name} has no orchestrator agent recorded: run \`ateam team attach ${team.id}\` first.`;
  const name = scheduleName(def, step);
  const declared = { cron: given, ...(step.timezone ? { timezone: step.timezone } : {}), promptSha: promptSha(step.prompt) };
  const estimate = describeEstimate(estimateSchedule(given, step.timezone, ctx.store.folder(team.id), (ctx.now ?? (() => new Date()))().getTime()));
  const where = `"${given}"${step.timezone ? ` (${step.timezone})` : ' (UTC)'} on ${team.name}'s orchestrator: ${estimate}`;
  const rows = live && 'schedules' in live ? live.schedules : undefined;
  // The schedule on this orchestrator: found by its name, because the catch-up creates it again under a new id when the orchestrator was replaced (the recorded id is then
  // a completed schedule of the old one); a recorded id counts only while it still targets this orchestrator.
  const mine = rows?.find(r => r.name === name && r.target?.agentId === agentId && r.status !== 'completed') ?? rows?.find(r => r.id === item?.schedule?.id && r.target?.agentId === agentId && r.status !== 'completed');
  const recorded = item?.schedule && item.schedule.cron === declared.cron && item.schedule.timezone === declared.timezone && item.schedule.promptSha === declared.promptSha;
  // What Paseo holds is what runs: a cron, time zone, prompt or name edited there is drift, and the install puts it back; the registry is compared only when Paseo could not be asked
  // (a dry run does not need the daemon), and a missing schedule is found by the next install that can ask.
  const atPaseo = mine && mine.name === name && mine.cadence.type === 'cron' && mine.cadence.expression === given && (mine.cadence.timezone ?? 'UTC') === (step.timezone ?? 'UTC') && mine.prompt === step.prompt && mine.id === item?.schedule?.id;
  const same = rows === undefined ? recorded : atPaseo && recorded;
  if (same) return { ...base, action: 'done', text: `${key}: already declared (${where})` };
  const remember = (id: string): Item => ({ key, schedule: { id, name, ...declared } });
  const cadence = { type: 'cron' as const, expression: given, ...(step.timezone ? { timezone: step.timezone } : {}) };
  const unreachable = live && 'why' in live ? ` (Paseo could not be asked: ${live.why})` : '';
  if (mine) {
    return {
      ...base, action: 'add', text: `${key}: update "${name}" (${mine.id}) to ${where}`,
      run: async () => {
        if (!ctx.schedules) throw new Error('Paseo\'s schedules cannot be reached from here');
        const updated = await ctx.schedules.update({ id: mine.id, name, prompt: step.prompt, cadence });
        return remember(updated.id);
      },
    };
  }
  return {
    ...base, action: 'add', text: item?.schedule && rows === undefined ? `${key}: update "${name}" (${item.schedule.id}) to ${where}${unreachable}` : `${key}: create "${name}" at ${where}${item ? ' (the one made earlier is gone from Paseo)' : ''}${unreachable}`,
    run: async () => {
      if (!ctx.schedules) throw new Error('Paseo\'s schedules cannot be reached from here');
      // Paseo's list could not be read: the one made earlier is changed by its id (a second one would run beside it). A new one is made only when Paseo then says, by a list that
      // can be read, that nothing of that id or name is on this orchestrator; any other failure (a deadline, a dropped connection: the change may even have been made) stops here.
      if (item?.schedule && rows === undefined) {
        try {
          return remember((await ctx.schedules.update({ id: item.schedule.id, name, prompt: step.prompt, cadence })).id);
        } catch (error) {
          let again: ScheduleRecord[];
          try {
            again = await ctx.schedules.list();
          } catch {
            throw new Error(`${name}: the update failed (${(error as Error).message}) and Paseo cannot be asked whether the schedule is still there; nothing was created. Run the install again.`);
          }
          const there = again.find(r => r.status !== 'completed' && (r.id === item.schedule!.id || (r.name === name && r.target?.agentId === agentId)));
          if (there) throw new Error(`${name}: the update failed (${(error as Error).message}) and the schedule ${there.id} is still there; nothing was created. Run the install again.`);
        }
      }
      const created = await ctx.schedules.create({ name, prompt: step.prompt, cadence, agentId });
      return remember(created.id);
    },
  };
}

const lines = (rows: string[]): string => rows.join('\n') + '\n';

export async function installAoo(args: InstallArgs, ctx: InstallContext): Promise<Result> {
  const found = findDefinitions(ctx.env);
  const chain = resolveChain(args.name, found.definitions);
  if (typeof chain === 'string') return { code: 1, err: chain + '\n' };
  const settings = parseSettings(args.set, chain);
  if (typeof settings === 'string') return { code: 2, err: settings + '\n' };
  let team: Team | undefined;
  if (args.team) {
    const hit = ctx.findTeam(args.team);
    if ('error' in hit) return { code: 1, err: hit.error + '\n' };
    team = hit.team;
  }
  const registry = loadRegistry({ env: ctx.env, store: ctx.store, ...(ctx.home ? { home: ctx.home } : {}) }) ?? {};
  const planned: Planned[] = [];
  let live: Live;
  // Paseo is asked only when a schedule is going to be declared (an opt-in one that nothing turns on needs nothing from it).
  const declares = (step: Step): boolean => step.type === 'schedule' && Boolean(cronSetting(step.cron) ? String(settings[cronSetting(step.cron)!] ?? '').trim() : step.cron);
  if (chain.some(d => d.steps.some(declares))) {
    try {
      live = ctx.schedules ? { schedules: await ctx.schedules.list() } : { why: 'no daemon connection here' };
    } catch (error) {
      live = { why: (error as Error).message };
    }
  }
  for (const def of chain) {
    const entry = registry[def.name];
    const needsTeam = def.steps.some(s => s.type === 'always-on' || s.type === 'team-file' || s.type === 'schedule');
    if (entry?.team && team && entry.team !== team.id && needsTeam) return { code: 1, err: `${def.name} is installed for another team (${entry.team}). Uninstall it first: ateam aoo uninstall ${def.name}\n` };
    const steps = plan(def, entry, args, settings, needsTeam ? team ?? (entry?.team ? ctx.store.get(entry.team) : undefined) : undefined, ctx, live);
    if (typeof steps === 'string') return { code: 2, err: steps + '\n' };
    planned.push(...steps);
  }

  const todo = planned.filter(p => p.action !== 'done');
  const header = `Installing ${args.name}${chain.length > 1 ? ` (with ${chain.filter(d => d.name !== args.name).map(d => d.name).join(', ')})` : ''}:`;
  const warnings = planned.filter(p => p.warn).map(p => `Note: ${p.def.name}: ${p.warn}`);
  const rows = [header, ...planned.map(p => `  ${p.def.name}: ${p.text}`)];
  if (!todo.length) return { code: 0, out: lines([...rows, `${args.name} is already installed; nothing to do.`, ...warnings]), json: { installed: args.name, changed: [], ...(warnings.length ? { warnings } : {}) } };
  if (args.dryRun) return { code: 0, out: lines([...rows, '(dry run: nothing changed)']), json: { dryRun: true, plan: planned.map(p => ({ definition: p.def.name, key: p.key, action: p.action })) } };
  if (planned.some(p => p.action === 'add') && !args.yes) {
    if (!ctx.confirm) return { code: 2, err: lines([...rows, `Nothing was changed. Run it again with --yes to install, or with --dry-run to only see the plan.`]) };
    if (!(await ctx.confirm(rows))) return { code: 1, err: 'Not installed.\n' };
  }

  const now = (ctx.now ?? (() => new Date()))().toISOString();
  const done: string[] = [];
  for (const def of chain) {
    const mine = planned.filter(p => p.def.name === def.name);
    if (!mine.some(p => p.action !== 'done')) continue;
    const entry: Installed = registry[def.name] ?? { name: def.name, installedAt: now, source: def.dir, requires: def.requires, added: [], adopted: [], pending: [] };
    registry[def.name] = entry;
    if (team && def.steps.some(s => s.type === 'always-on' || s.type === 'team-file' || s.type === 'schedule')) entry.team = team.id;
    if (Object.keys(settings).length) entry.settings = { ...entry.settings, ...Object.fromEntries(Object.entries(settings).filter(([k]) => def.settings[k])) };
    for (const p of mine) {
      if (p.action === 'done' || p.action === 'pending' || !p.run) continue;
      try {
        const item = await p.run();
        const list = p.action === 'add' ? entry.added : entry.adopted;
        const at = list.findIndex(x => x.key === item.key);
        if (at >= 0) list[at] = item; else list.push(item);
        writeRegistry(registry, ctx.env);
        done.push(`${def.name}: ${p.key} ${p.action === 'add' ? 'added' : 'was already there'}`);
      } catch (error) {
        writeRegistry(registry, ctx.env);
        return { code: 1, err: lines([`${def.name}: ${p.key} failed: ${(error as Error).message}`, ...(done.length ? ['What was done before it is recorded; `ateam aoo uninstall ' + args.name + '` undoes it.'] : [])]), out: done.length ? lines(done) : undefined };
      }
    }
    entry.pending = mine.filter(p => p.action === 'pending').map(p => p.key);
    writeRegistry(registry, ctx.env);
  }
  done.push(...warnings);
  const pending = planned.filter(p => p.action === 'pending');
  const target = chain.find(d => d.name === args.name)!;
  const sleeps = await ctx.sleepWarning?.().catch(() => undefined);
  const out = lines([...done, pending.length ? `${args.name} is installed except for ${pending.map(p => p.key).join(', ')}, which wait for a team.${target.next ? `\n${target.next}` : ' Run the install again with --team <name>.'}` : `${args.name} is installed.`, ...(sleeps ? [sleeps] : [])]);
  return { code: 0, out, json: { installed: args.name, done, pending: pending.map(p => p.key) } };
}

interface UninstallArgs { name: string; yes?: boolean; dryRun?: boolean }

export async function uninstallAoo(args: UninstallArgs, ctx: InstallContext): Promise<Result> {
  const registry = loadRegistry({ env: ctx.env, store: ctx.store, ...(ctx.home ? { home: ctx.home } : {}) }) ?? {};
  const entry = registry[args.name];
  if (!entry) return { code: 0, out: `${args.name} is not installed; nothing to remove.\n`, json: { removed: [] } };
  const dependents = Object.values(registry).filter(e => e.name !== args.name && e.requires.includes(args.name)).map(e => e.name);
  if (dependents.length) return { code: 1, err: `${dependents.join(', ')} ${dependents.length === 1 ? 'needs' : 'need'} ${args.name}. Uninstall ${dependents.length === 1 ? 'it' : 'them'} first.\n` };

  const undo: Array<{ text: string; run: () => Promise<void>; confirm?: boolean }> = [];
  const kept: string[] = [];
  for (const item of [...entry.added].reverse()) {
    const key = item.key;
    if (key === 'launchd') undo.push({ text: `launchd: unload the job and remove ${tilde(item.path ?? '')}`, run: async () => { const r = await ctx.launchd.run('uninstall'); if (!r.ok) throw new Error(r.text); } });
    else if (key === 'always-on') {
      const team = entry.team ? ctx.store.get(entry.team) : undefined;
      if (team && !team.endedAt && isAlwaysOn(team)) undo.push({ text: `always-on: take the mark off ${team.name} (the team, its members and its charter stay)`, run: async () => { unmarkAlwaysOn(ctx.store, team.id); } });
    } else if (key.startsWith('team-file:') || key.startsWith('template:')) {
      const path = item.path ?? '';
      if (!path || !existsSync(path)) continue;
      if (item.sha && sha(readFileSync(path, 'utf8')) !== item.sha) kept.push(`${key}: ${tilde(path)} was edited since; left as it is`);
      else undo.push({ text: `${key}: remove ${tilde(path)}`, run: async () => { rmSync(path, { force: true }); } });
    } else if (key.startsWith('schedule:') && item.schedule) {
      const scheduled = item.schedule;
      undo.push({ text: `${key}: delete the Paseo schedule "${scheduled.name}" (${scheduled.id})`, run: async () => {
        if (!ctx.schedules) throw new Error('Paseo\'s schedules cannot be reached from here');
        // The recorded id, and the schedule of that name on the team's orchestrator, which is another id once the catch-up made it again for a replaced orchestrator.
        const ids = new Set([scheduled.id]);
        const agentId = entry.team ? ctx.store.get(entry.team)?.orchestrator?.agentId : undefined;
        if (agentId) for (const row of await ctx.schedules.list()) if (row.name === scheduled.name && row.target.agentId === agentId) ids.add(row.id);
        for (const id of ids) await ctx.schedules.delete(id);
      } });
    } else if (key === 'gate:pr') undo.push({ text: 'gate:pr: turn the PR gate off (the team\'s gate.json and pr-gate.json stay)', confirm: false, run: async () => {} });
  }
  const keepGate = args.name !== KEPT && entry.adopted.some(item => item.key === 'gate:pr');
  if (args.name === KEPT) undo.push({ text: 'gate:pr: stop running the PR gate (it was on before A-team recorded it; the teams\' gate.json files stay)', run: async () => {} });
  else for (const item of entry.adopted) kept.push(item.key === 'gate:pr' ? `gate:pr: the PR gate was already on before the install, so it stays on (\`ateam aoo uninstall ${KEPT}\` turns it off)` : `${item.key}: was there before the install; left as it is${item.key === 'launchd' ? ' (remove it with `ateam autostart uninstall`)' : ''}`);
  const rows = [`Uninstalling ${args.name}:`, ...undo.map(u => `  ${u.text}`), ...kept.map(k => `  kept: ${k}`)];
  if (args.dryRun) return { code: 0, out: lines([...rows, '(dry run: nothing changed)']) };
  if (undo.some(u => u.confirm !== false) && !args.yes) {
    if (!ctx.confirm) return { code: 2, err: lines([...rows, 'Nothing was changed. Run it again with --yes to uninstall.']) };
    if (!(await ctx.confirm(rows))) return { code: 1, err: 'Not uninstalled.\n' };
  }
  const removed: string[] = [];
  for (const step of undo) {
    try {
      await step.run();
      removed.push(step.text);
    } catch (error) {
      return { code: 1, err: `${step.text} failed: ${(error as Error).message}\nThe rest of ${args.name} is still recorded; run the uninstall again once that is fixed.\n`, out: removed.length ? lines(removed) : undefined };
    }
  }
  delete registry[args.name];
  if (keepGate) registry[KEPT] = { name: KEPT, installedAt: registry[KEPT]?.installedAt ?? entry.installedAt, source: 'left in place by an uninstall', requires: [], added: [], adopted: [{ key: 'gate:pr' }], pending: [] };
  writeRegistry(registry, ctx.env);
  return { code: 0, out: lines([...removed, ...kept.map(k => `kept: ${k}`), `${args.name} is uninstalled.`]), json: { removed, kept } };
}

/** Every definition with whether it is installed, and the folders that are not valid definitions. */
export function availableAoo(ctx: Pick<InstallContext, 'env' | 'store' | 'home'>): Result {
  const found = findDefinitions(ctx.env);
  const registry: Registry = loadRegistry({ env: ctx.env, store: ctx.store, ...(ctx.home ? { home: ctx.home } : {}) }) ?? {};
  const rows = found.definitions.map(def => {
    const entry = registry[def.name];
    return { name: def.name, source: def.source, state: entry ? (entry.pending.length ? 'installed, waiting for a team' : 'installed') : 'not installed', requires: def.requires, description: def.description };
  });
  const keptGate = registry[KEPT] ? `${KEPT}  the PR gate stays on: it was on before A-team recorded it (\`ateam aoo uninstall ${KEPT}\` turns it off)\n` : '';
  const text = keptGate + (rows.length
    ? rows.map(r => `${r.name}  ${r.state}  (${r.source}${r.requires.length ? `, needs ${r.requires.join(' and ')}` : ''})\n    ${r.description}`).join('\n') + '\n'
    : 'No definitions found.\n');
  return { code: 0, out: text + found.problems.map(p => `problem: ${p}\n`).join(''), json: { definitions: rows, problems: found.problems, ...(registry[KEPT] ? { kept: ['gate:pr'] } : {}) } };
}
