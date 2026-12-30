// `ateam aoo list|status|pause|resume|enable|disable|attach`: always-on orchestrators from a terminal. Everything but the
// state of the orchestrator's agent comes from the team records on disk; nothing here posts outside, stops an agent or deletes anything.
import { readFault } from '../team/faultFile';
import { readHung } from '../team/hungFile';
import { runCommand, type Exec } from '../autostart/exec';
import type { Team } from '../model/types';
import { teamsDir } from '../shared';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describeCompactions, describeSpend, localDay, spendOf } from '../metrics/spend';
import { budgetCountsOf, compactionOf, dailyBudgetOf, isAlwaysOn, isPaused, listAlwaysOnTeams, markAlwaysOn, pauseAlwaysOn, resumeAlwaysOn, shellArg, unmarkAlwaysOn } from '../team/alwaysOn';
import { TeamStore } from '../team/store';
import { clearTerminalAttached, Inbox, markTerminalAttached, type InboxEntry } from '../inbox';
import { inboxFile } from './inbox';
import { openOpencode } from './opencode';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { launchAgentsDir, plistPath } from '../autostart/plist';
import { runAutostartCommand } from '../autostart/command';
import { sleepWarning } from './sleep';
import { availableAoo, installAoo, type InstallContext, type Launchd, type Result, uninstallAoo } from './install';
import { scaffoldAoo } from './scaffold';
import { signalAoo } from './signal';
import { aooState, PERMISSION_ASK_FRESH_MS, readAooSignals, readAutostartLog } from '../team/aooState';
import { logFile } from '../autostart/log';
import { describeSchedule, describeSchedules, liveSchedules, scheduleUsdPerDay, schedulesOf } from './scheduleStatus';
import { daemonScheduleApi, type ScheduleAdmin } from '../inbox/scheduleCatchUp';

export const AOO_ACTIONS = ['list', 'status', 'pause', 'resume', 'enable', 'disable', 'attach', 'available', 'install', 'uninstall', 'new'] as const;
export type AooAction = (typeof AOO_ACTIONS)[number];

interface AooResult {
  code: number;
  out?: string;
  err?: string;
  json?: unknown;
}

export interface AooContext {
  env: NodeJS.ProcessEnv;
  store?: TeamStore;
  exec?: Exec;
  now?: () => Date;
  /** Opens the session in the opencode TUI on this terminal (in the team's directory) and returns its exit code. */
  openSession?: (sessionId: string, env: NodeJS.ProcessEnv, directory?: string) => Promise<number>;
  /** The user's inbox. Default: `~/.agent-teams/inbox.jsonl` (`$AGENT_TEAMS_HOME`). */
  inbox?: Inbox;
  /** Prints before the session opens (the inbox). Default: stdout. */
  print?: (text: string) => void;
  /** install, uninstall: the CLI bundle (the launchd job runs it), the launchd job (default: `autostart install` and `uninstall`), the user's home, and the question to the user. */
  bundle?: string;
  launchd?: Launchd;
  home?: string;
  confirm?: (lines: string[]) => Promise<boolean>;
  /** install, uninstall: Paseo's schedules (a definition's `schedule` step). Default: the daemon at `$PASEO_URL`. */
  schedules?: ScheduleAdmin;
}

interface AooArgs {
  name?: string;
  json?: boolean;
  /** enable: the daily budget in dollars. */
  budget?: number;
  budgetCounts?: 'autonomous' | 'all';
  /** install: the team a watcher is for, `--set key=value` settings, and the user's yes. */
  team?: string;
  set?: string[];
  yes?: boolean;
  dryRun?: boolean;
}

/**
 * While the TUI runs in this terminal: Ctrl-C belongs to it, and a terminal closed or a kill removes the marker before this process
 * goes. Returns what puts the signals back.
 */
function holdUntilQuit(clear: () => void): () => void {
  const ignore = () => {};
  const quit = (code: number) => () => { clear(); process.exit(code); };
  const handlers = [['SIGINT', ignore], ['SIGTERM', quit(143)], ['SIGHUP', quit(129)]] as const;
  for (const [signal, handler] of handlers) process.on(signal, handler);
  return () => { for (const [signal, handler] of handlers) process.off(signal, handler); };
}

/** The team named `name` (its id, its name in any case, or the start of its id); with no name, the only always-on team. */
function findAooTeam(store: TeamStore, name: string | undefined, always = true): { team: Team } | { error: string } {
  const pool = (always ? listAlwaysOnTeams(store) : store.list().filter(team => !team.endedAt));
  if (!name) {
    if (pool.length === 1) return { team: pool[0]! };
    return { error: pool.length ? `Which one? ${pool.map(t => t.name).join(', ')}.` : 'There is no always-on orchestrator. Mark a team with `ateam aoo enable <team>`.' };
  }
  const lower = name.toLowerCase();
  const exact = pool.filter(team => team.id === name || team.name.toLowerCase() === lower);
  const hits = exact.length ? exact : pool.filter(team => team.id.startsWith(lower));
  if (hits.length === 1) return { team: hits[0]! };
  if (hits.length > 1) return { error: `"${name}" is ${hits.length} teams: ${hits.map(t => `${t.name} (${t.id})`).join(', ')}. Use the id.` };
  const other = store.list().find(team => team.id === name || team.name.toLowerCase() === lower);
  if (other?.endedAt) return { error: `${other.name} has ended.` };
  if (other && !isAlwaysOn(other)) return { error: `${other.name} is not an always-on orchestrator. Mark it with \`ateam aoo enable ${shellArg(other.name)}\`.` };
  return { error: `No always-on orchestrator "${name}".${pool.length ? ` Known: ${pool.map(t => t.name).join(', ')}.` : ''}` };
}

/** The Paseo status of each agent (`running`, `idle`, `closed`, ...), by id, and when each last changed (`moved`, ms); undefined when `paseo ls` cannot be read. */
async function agentStates(exec: Exec): Promise<(Map<string, string> & { moved: Map<string, number> }) | undefined> {
  const states = Object.assign(new Map<string, string>(), { moved: new Map<string, number>() });
  try {
    const result = await exec('paseo', ['ls', '-a', '--json'], { timeoutMs: 8000 });
    if (result.code !== 0) return undefined;
    for (const agent of JSON.parse(result.stdout) as Array<{ id?: string; status?: string; archivedAt?: string | null; updatedAt?: string }>) {
      if (!agent.id) continue;
      states.set(agent.id, agent.archivedAt ? 'archived' : agent.status ?? 'unknown');
      const at = Date.parse(agent.updatedAt ?? '');
      if (!Number.isNaN(at)) states.moved.set(agent.id, at);
    }
  } catch {
    return undefined; // no daemon or an unreadable answer: the state is `unknown`
  }
  return states;
}

/**
 * Whether a member of the team has a permission request open right now (`paseo agent inspect`), asked only when the inbox holds a permission ask old
 * enough to be in doubt (aooState.ts): undefined when that is not in doubt, or when a member could not be asked (Paseo failed, or it is on another host) and nobody is seen waiting.
 */
async function pendingAsksOf(team: Team, inbox: Inbox, exec: Exec, now: Date): Promise<boolean | undefined> {
  const old = inbox.list({ team: team.id, unread: true }).some(entry => entry.kind === 'permission' && now.getTime() - Date.parse(entry.at) > PERMISSION_ASK_FRESH_MS);
  if (!old) return undefined;
  let unknown = false;
  for (const member of team.members) {
    // A member on another host has its requests there, and its asks are routed here: nobody looks at that host from this one, so its ask is kept.
    if (member.host) { unknown = true; continue; }
    try {
      const result = await exec('paseo', ['agent', 'inspect', member.agentId, '--json'], { timeoutMs: 8000 });
      if (result.code !== 0) { unknown = true; continue; }
      const waiting = (JSON.parse(result.stdout) as { PendingPermissions?: unknown[] }).PendingPermissions;
      if (Array.isArray(waiting) && waiting.length > 0) return true;
    } catch {
      unknown = true;
    }
  }
  return unknown ? undefined : false;
}

/** Rows as columns padded to align, three spaces apart, no borders (like `kubectl get`); the last column is not padded. */
const listTable = (lines: string[][]): string => {
  const widths = lines[0]!.map((_, i) => Math.max(...lines.map(line => line[i]!.length)));
  return lines.map(line => line.map((cell, i) => (i === line.length - 1 ? cell : cell.padEnd(widths[i]! + 3))).join('') + '\n').join('');
};

const day = (iso: string): string => iso.replace('T', ' ').replace(/:\d\d(\.\d+)?Z$/, 'Z');

/** The one-word health of the team (server/team/aooState.ts), from the records on disk, the inbox, the watchdog's log and Paseo's list. */
const healthOf = (team: Team, agents: (Map<string, string> & { moved?: Map<string, number> }) | undefined, store: TeamStore, inbox: Inbox, env: NodeJS.ProcessEnv, now: Date, pendingAsks?: boolean) =>
  aooState(readAooSignals({ team, now: now.getTime(), agents, unread: inbox.list({ team: team.id, unread: true }), teamFolder: id => store.folder(id), autostartLog: readAutostartLog(logFile(env)), dailyBudget: dailyBudgetOf(team), hung: readHung(store.folder(team.id)), fault: readFault(store.folder(team.id)), ...(pendingAsks === undefined ? {} : { pendingAsks }), ...(agents?.moved ? { agentMoved: agents.moved } : {}) }));

const entryLine = (entry: InboxEntry): string => `  ${day(entry.at)}${entry.kind ? ` [${entry.kind}]` : ''} ${entry.title}${entry.text ? `: ${entry.text}` : ''}${entry.url ? ` ${entry.url}` : ''}`;

function readMetrics(store: TeamStore, team: Team): string {
  try { return readFileSync(join(store.folder(team.id), 'metrics.jsonl'), 'utf8'); } catch { return ''; }
}

export async function runAoo(action: AooAction, args: AooArgs, ctx: AooContext): Promise<AooResult> {
  const store = ctx.store ?? new TeamStore(teamsDir(ctx.env));
  const now = ctx.now ?? (() => new Date());
  const exec = ctx.exec ?? runCommand;
  const inbox = ctx.inbox ?? new Inbox({ file: inboxFile(ctx.env) });

  if (action === 'list') {
    const teams = listAlwaysOnTeams(store);
    const states = teams.length ? await agentStates(exec) : new Map<string, string>();
    const live = teams.length ? await liveSchedules(exec) : undefined;
    const rows = await Promise.all(teams.map(async team => ({ schedules: schedulesOf(team, store, ctx.env, live, now().getTime()), id: team.id, name: team.name, state: healthOf(team, states, store, inbox, ctx.env, now(), await pendingAsksOf(team, inbox, exec, now())).state, dailyBudget: dailyBudgetOf(team), since: team.alwaysOn!.since, sessionId: team.orchestrator?.sessionId })));
    if (args.json) return { code: 0, json: rows.map(r => ({ ...r, schedulesUsdPerDay: scheduleUsdPerDay(r.schedules) })) };
    const table = listTable([['NAME', 'STATE', 'BUDGET', 'SCHEDULES', 'TEAM ID'], ...rows.map(r => [r.name, r.state, `$${r.dailyBudget}/day`, r.schedules.length ? `${r.schedules.length}, ~$${scheduleUsdPerDay(r.schedules).toFixed(2)}/day` : 'none', r.id])]);
    if (!rows.length) return { code: 0, out: `${table}No always-on orchestrators. Mark a team with \`ateam aoo enable <team>\`.\n` };
    const detail = rows.flatMap(r => r.schedules.map(v => `  ${r.name}: ${describeSchedule(v)}`));
    return { code: 0, out: detail.length ? `${table}\nSchedules (cron, next run, estimated cost a day):\n${detail.join('\n')}\n` : table };
  }

  if (action === 'available' || action === 'install' || action === 'uninstall' || action === 'new') {
    if (action === 'new') return scaffoldAoo(args.name, ctx.env);
    const home = ctx.home ?? homedir();
    const launchd: Launchd = ctx.launchd ?? {
      present: () => existsSync(plistPath(launchAgentsDir(home))),
      run: async verb => {
        if (!ctx.bundle) return { ok: false, text: 'the CLI bundle is not known here' };
        const r = await runAutostartCommand(verb, {}, { env: ctx.env, bundle: ctx.bundle, exec });
        return { ok: r.code === 0, text: (r.err || r.out || '').trim() };
      },
    };
    const install: InstallContext = { env: ctx.env, store, launchd, findTeam: name => findAooTeam(store, name, false), home, now, sleepWarning: () => sleepWarning(exec), schedules: ctx.schedules ?? daemonScheduleApi(), ...(ctx.confirm ? { confirm: ctx.confirm } : {}) };
    if (action === 'available') return availableAoo(install);
    if (!args.name) return { code: 2, err: `aoo ${action} <name>: see \`ateam aoo available\` for the names.\n` };
    const done = (result: Result): Result => {
      if (result.code === 0 && !args.dryRun) signalAoo(ctx.env);
      return result;
    };
    if (action === 'uninstall') return done(await uninstallAoo({ name: args.name, yes: args.yes, dryRun: args.dryRun }, install));
    return done(await installAoo({ name: args.name, team: args.team, set: args.set, budget: args.budget, budgetCounts: args.budgetCounts, yes: args.yes, dryRun: args.dryRun }, install));
  }

  if (action === 'enable') {
    if (!args.name) return { code: 2, err: 'aoo enable <team> [--budget <dollars>] [--budget-counts all|autonomous]\n' };
    const found = findAooTeam(store, args.name, false);
    if ('error' in found) return { code: 1, err: found.error + '\n' };
    try {
      const team = markAlwaysOn(store, found.team.id, { ...(args.budget !== undefined ? { dailyBudget: args.budget } : {}), ...(args.budgetCounts ? { budgetCounts: args.budgetCounts } : {}), now: now() });
      const out = `${team.name} is an always-on orchestrator: $${dailyBudgetOf(team)}/day${', retire keep, external ask'}. Attach with \`ateam aoo attach ${shellArg(team.name)}\`.\n`;
      signalAoo(ctx.env);
      return { code: 0, out, json: { id: team.id, name: team.name, alwaysOn: team.alwaysOn } };
    } catch (error) {
      return { code: 1, err: `${(error as Error).message}\n` };
    }
  }

  const found = findAooTeam(store, args.name);
  if ('error' in found) return { code: action === 'status' || action === 'attach' ? 1 : 2, err: found.error + '\n' };
  const team = found.team;

  if (action === 'disable') {
    unmarkAlwaysOn(store, team.id);
    signalAoo(ctx.env);
    return { code: 0, out: `${team.name} is a normal team again (its charter still keeps its members and asks before posting outside).\n` };
  }
  if (action === 'pause') {
    const paused = pauseAlwaysOn(store, team.id, { by: 'user', now: now() });
    return { code: 0, out: `${team.name} is paused since ${day(paused.alwaysOn!.pausedAt!)}: it is not brought back and its schedules stay off. Resume with \`ateam aoo resume ${shellArg(team.name)}\`.\n`, json: { id: team.id, paused: true } };
  }
  if (action === 'resume') {
    resumeAlwaysOn(store, team.id);
    // The budget stop that paused it is answered by this: its inbox entry is read, the team's other entries are left as they are.
    const cleared = await inbox.markRead({ team: team.id, kind: 'budget', upTo: now() });
    return { code: 0, out: `${team.name} is resumed.${cleared ? ` (${cleared} budget ${cleared === 1 ? 'entry' : 'entries'} in the inbox marked read.)` : ''}\n`, json: { id: team.id, paused: false, budgetEntriesRead: cleared } };
  }

  if (action === 'status') {
    const states = await agentStates(exec);
    const unread = inbox.list({ team: team.id, unread: true });
    const health = healthOf(team, states, store, inbox, ctx.env, now(), await pendingAsksOf(team, inbox, exec, now()));
    const liveRows = await liveSchedules(exec);
    const schedules = schedulesOf(team, store, ctx.env, liveRows, now().getTime());
    const info = {
      id: team.id, name: team.name, state: health.state, reason: health.reason, todo: health.todo, dailyBudget: dailyBudgetOf(team), since: team.alwaysOn!.since,
      ...(team.alwaysOn!.pausedAt ? { pausedAt: team.alwaysOn!.pausedAt, pausedBy: team.alwaysOn!.pausedBy, ...(team.alwaysOn!.pauseReason ? { pauseReason: team.alwaysOn!.pauseReason } : {}) } : {}),
      budgetCounts: budgetCountsOf(team),
      compaction: compactionOf(team),
      today: spendOf(readMetrics(store, team), { day: localDay(now().getTime()), since: team.alwaysOn!.since }),
      sessionId: team.orchestrator?.sessionId, agentId: team.orchestrator?.agentId, inboxUnread: unread.length,
      schedules,
      schedulesUsdPerDay: scheduleUsdPerDay(schedules),
    };
    if (args.json) return { code: 0, json: info };
    const lines = [
      `${team.name} (${team.id})`,
      `  state: ${info.state}: ${info.reason}`,
      `  to do: ${info.todo}`,
      `  daily budget: $${info.dailyBudget} for ${info.budgetCounts === 'all' ? 'every turn' : 'autonomous turns (schedule, event, restart); what you ask for is not counted'}; always-on since ${day(info.since)}`,
      `  compaction: ${info.compaction.enabled ? `at idle, above ${info.compaction.at} tokens of context` : 'off (the definition opts out)'}`,
      ...describeSchedules(schedules, existsSync(join(store.folder(team.id), 'gate.json')) ? 'it is woken by the PR gate, which costs nothing, and nothing wakes it on a clock' : 'nothing wakes it on a clock', liveRows !== undefined),
      `  today: ${describeSpend(info.today, { compactionsApart: true })}`,
      ...(describeCompactions(info.today) ? [`  compactions today: ${describeCompactions(info.today)}`] : []),
      ...(info.pausedAt ? [`  paused since ${day(info.pausedAt)}${info.pausedBy ? ` by ${info.pausedBy}` : ''}${info.pauseReason ? `: ${info.pauseReason}` : ''}`] : []),
      `  session: ${info.sessionId ?? 'none'}${info.agentId ? ` (agent ${info.agentId})` : ''}`,
      `  inbox: ${unread.length ? `${unread.length} unread` : 'nothing unread'}`,
      ...unread.slice(-3).map(entryLine),
    ];
    return { code: 0, out: lines.join('\n') + '\n' };
  }

  // attach
  const sessionId = team.orchestrator?.sessionId;
  if (!sessionId) return { code: 1, err: `${team.name} has no orchestrator session recorded: run \`ateam team attach ${team.id}\` first.\n` };
  const print = ctx.print ?? ((text: string) => void process.stdout.write(text));
  const folder = store.folder(team.id);
  // The marker first: from now on a notice for the user goes to the terminal, not the inbox. It is removed whenever this process ends.
  markTerminalAttached(folder);
  const release = ctx.openSession ? () => {} : holdUntilQuit(() => clearTerminalAttached(folder));
  try {
    const entries = inbox.list({ team: team.id, unread: true });
    print(entries.length
      ? `Inbox for ${team.name}: ${entries.length} unread\n${entries.map(entryLine).join('\n')}\n\n`
      : `Inbox for ${team.name}: nothing unread.\n\n`);
    // Shown, so read: a terminal that dies in the TUI must not show them twice.
    if (entries.length) await inbox.markRead({ team: team.id, upTo: entries[entries.length - 1]!.at });
    if (isPaused(team)) print(`(${team.name} is paused: it will not wake by itself until \`ateam aoo resume ${shellArg(team.name)}\`.)\n\n`);
    const code = await (ctx.openSession ?? openOpencode)(sessionId, ctx.env, team.directory);
    return { code, ...(code === 0 ? {} : { err: `opencode exited with ${code}. ${team.name} keeps running.\n` }) };
  } finally {
    release();
    clearTerminalAttached(folder);
  }
}
