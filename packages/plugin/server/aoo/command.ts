// `agent-teams aoo list|status|pause|resume|enable|disable|attach` (G7): always-on orchestrators from a terminal. Everything but the
// state of the orchestrator's agent comes from the team records on disk; nothing here posts outside, stops an agent or deletes anything.
import { spawn } from 'node:child_process';
import { runCommand, type Exec } from '../autostart/exec';
import type { Team } from '../model/types';
import { teamsDir } from '../shared';
import { dailyBudgetOf, isAlwaysOn, isPaused, listAlwaysOnTeams, markAlwaysOn, pauseAlwaysOn, resumeAlwaysOn, shellArg, unmarkAlwaysOn } from '../team/alwaysOn';
import { TeamStore } from '../team/store';
import { clearTerminalAttached, Inbox, markTerminalAttached, type InboxEntry } from '../inbox';
import { inboxFile } from './inbox';

export const AOO_ACTIONS = ['list', 'status', 'pause', 'resume', 'enable', 'disable', 'attach'] as const;
export type AooAction = (typeof AOO_ACTIONS)[number];

export interface AooResult {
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
  /** Runs `opencode attach --session <id>` in this terminal and returns its exit code. */
  openSession?: (sessionId: string, env: NodeJS.ProcessEnv) => Promise<number>;
  /** The user's inbox. Default: `~/.agent-teams/inbox.jsonl` (`$AGENT_TEAMS_HOME`). */
  inbox?: Inbox;
  /** Prints before the session opens (the inbox). Default: stdout. */
  print?: (text: string) => void;
}

export interface AooArgs {
  name?: string;
  json?: boolean;
  /** enable: the daily budget in dollars. */
  budget?: number;
}

/** The default `openSession`: the opencode TUI on this terminal; quitting it ends only the TUI, the session keeps running server-side. */
const openOpencode = (sessionId: string, env: NodeJS.ProcessEnv): Promise<number> => new Promise(resolve => {
  const child = spawn('opencode', ['attach', '--session', sessionId], { stdio: 'inherit', env });
  child.on('error', error => {
    process.stderr.write(`agent-teams: could not run opencode (${error.message}).\n`);
    resolve(127);
  });
  child.on('exit', (code, signal) => resolve(code ?? (signal ? 1 : 0)));
});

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
export function findAooTeam(store: TeamStore, name: string | undefined, always = true): { team: Team } | { error: string } {
  const pool = (always ? listAlwaysOnTeams(store) : store.list().filter(team => !team.endedAt));
  if (!name) {
    if (pool.length === 1) return { team: pool[0]! };
    return { error: pool.length ? `Which one? ${pool.map(t => t.name).join(', ')}.` : 'There is no always-on orchestrator. Mark a team with `agent-teams aoo enable <team>`.' };
  }
  const lower = name.toLowerCase();
  const exact = pool.filter(team => team.id === name || team.name.toLowerCase() === lower);
  const hits = exact.length ? exact : pool.filter(team => team.id.startsWith(lower));
  if (hits.length === 1) return { team: hits[0]! };
  if (hits.length > 1) return { error: `"${name}" is ${hits.length} teams: ${hits.map(t => `${t.name} (${t.id})`).join(', ')}. Use the id.` };
  const other = store.list().find(team => team.id === name || team.name.toLowerCase() === lower);
  if (other?.endedAt) return { error: `${other.name} has ended.` };
  if (other && !isAlwaysOn(other)) return { error: `${other.name} is not an always-on orchestrator. Mark it with \`agent-teams aoo enable ${shellArg(other.name)}\`.` };
  return { error: `No always-on orchestrator "${name}".${pool.length ? ` Known: ${pool.map(t => t.name).join(', ')}.` : ''}` };
}

/** The Paseo status of each agent (`running`, `idle`, `closed`, ...), by id; empty when `paseo ls` cannot be read. */
async function agentStates(exec: Exec): Promise<Map<string, string>> {
  const states = new Map<string, string>();
  try {
    const result = await exec('paseo', ['ls', '-a', '--json'], { timeoutMs: 8000 });
    if (result.code !== 0) return states;
    for (const agent of JSON.parse(result.stdout) as Array<{ id?: string; status?: string; archivedAt?: string | null }>) {
      if (agent.id) states.set(agent.id, agent.archivedAt ? 'archived' : agent.status ?? 'unknown');
    }
  } catch {
    // no daemon or an unreadable answer: the state is shown as unknown
  }
  return states;
}

const day = (iso: string): string => iso.replace('T', ' ').replace(/:\d\d(\.\d+)?Z$/, 'Z');

const stateOf = (team: Team, states: Map<string, string>): string => {
  if (isPaused(team)) return `paused${team.alwaysOn?.pausedBy === 'budget' ? ' (budget)' : ''}`;
  const id = team.orchestrator?.agentId;
  return id ? states.get(id) ?? 'unknown' : 'no session';
};

export const entryLine = (entry: InboxEntry): string => `  ${day(entry.at)}${entry.kind ? ` [${entry.kind}]` : ''} ${entry.title}${entry.text ? `: ${entry.text}` : ''}${entry.url ? ` ${entry.url}` : ''}`;

export async function runAoo(action: AooAction, args: AooArgs, ctx: AooContext): Promise<AooResult> {
  const store = ctx.store ?? new TeamStore(teamsDir(ctx.env));
  const now = ctx.now ?? (() => new Date());
  const exec = ctx.exec ?? runCommand;
  const inbox = ctx.inbox ?? new Inbox({ file: inboxFile(ctx.env) });

  if (action === 'list') {
    const teams = listAlwaysOnTeams(store);
    const states = teams.length ? await agentStates(exec) : new Map<string, string>();
    const rows = teams.map(team => ({ id: team.id, name: team.name, state: stateOf(team, states), dailyBudget: dailyBudgetOf(team), since: team.alwaysOn!.since, sessionId: team.orchestrator?.sessionId }));
    if (args.json) return { code: 0, json: rows };
    if (!rows.length) return { code: 0, out: 'No always-on orchestrators. Mark a team with `agent-teams aoo enable <team>`.\n' };
    return { code: 0, out: rows.map(r => `${r.name}  ${r.state}  $${r.dailyBudget}/day  ${r.id}`).join('\n') + '\n' };
  }

  if (action === 'enable') {
    if (!args.name) return { code: 2, err: 'aoo enable <team> [--budget <dollars>]\n' };
    const found = findAooTeam(store, args.name, false);
    if ('error' in found) return { code: 1, err: found.error + '\n' };
    try {
      const team = markAlwaysOn(store, found.team.id, { ...(args.budget !== undefined ? { dailyBudget: args.budget } : {}), now: now() });
      const out = `${team.name} is an always-on orchestrator: $${dailyBudgetOf(team)}/day${', retire keep, external ask'}. Attach with \`agent-teams aoo attach ${shellArg(team.name)}\`.\n`;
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
    return { code: 0, out: `${team.name} is a normal team again (its charter still keeps its members and asks before posting outside).\n` };
  }
  if (action === 'pause') {
    const paused = pauseAlwaysOn(store, team.id, { by: 'user', now: now() });
    return { code: 0, out: `${team.name} is paused since ${day(paused.alwaysOn!.pausedAt!)}: it is not brought back and its schedules stay off. Resume with \`agent-teams aoo resume ${shellArg(team.name)}\`.\n`, json: { id: team.id, paused: true } };
  }
  if (action === 'resume') {
    resumeAlwaysOn(store, team.id);
    return { code: 0, out: `${team.name} is resumed.\n`, json: { id: team.id, paused: false } };
  }

  if (action === 'status') {
    const states = await agentStates(exec);
    const unread = inbox.list({ team: team.id, unread: true });
    const info = {
      id: team.id, name: team.name, state: stateOf(team, states), dailyBudget: dailyBudgetOf(team), since: team.alwaysOn!.since,
      ...(team.alwaysOn!.pausedAt ? { pausedAt: team.alwaysOn!.pausedAt, pausedBy: team.alwaysOn!.pausedBy, ...(team.alwaysOn!.pauseReason ? { pauseReason: team.alwaysOn!.pauseReason } : {}) } : {}),
      sessionId: team.orchestrator?.sessionId, agentId: team.orchestrator?.agentId, inboxUnread: unread.length,
    };
    if (args.json) return { code: 0, json: info };
    const lines = [
      `${team.name} (${team.id})`,
      `  state: ${info.state}`,
      `  daily budget: $${info.dailyBudget}; always-on since ${day(info.since)}`,
      ...(info.pausedAt ? [`  paused since ${day(info.pausedAt)}${info.pausedBy ? ` by ${info.pausedBy}` : ''}${info.pauseReason ? `: ${info.pauseReason}` : ''}`] : []),
      `  session: ${info.sessionId ?? 'none'}${info.agentId ? ` (agent ${info.agentId})` : ''}`,
      `  inbox: ${unread.length ? `${unread.length} unread` : 'nothing unread'}`,
      ...unread.slice(-3).map(entryLine),
    ];
    return { code: 0, out: lines.join('\n') + '\n' };
  }

  // attach
  const sessionId = team.orchestrator?.sessionId;
  if (!sessionId) return { code: 1, err: `${team.name} has no orchestrator session recorded: run \`agent-teams team attach ${team.id}\` first.\n` };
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
    if (isPaused(team)) print(`(${team.name} is paused: it will not wake by itself until \`agent-teams aoo resume ${shellArg(team.name)}\`.)\n\n`);
    const code = await (ctx.openSession ?? openOpencode)(sessionId, ctx.env);
    return { code, ...(code === 0 ? {} : { err: `opencode attach exited with ${code}. ${team.name} keeps running.\n` }) };
  } finally {
    release();
    clearTerminalAttached(folder);
  }
}
