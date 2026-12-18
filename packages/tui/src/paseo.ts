// The Paseo row: is this OpenCode session bound to its Paseo agent, with the team tools? And the reconnect that mends it.
//
// The signal is read directly, not from snapshot.json (which is written by the plugin's server side, the very thing that may be down):
//   1. `paseo agent inspect <orchestrator agent> --json`: the agent must exist, not be archived, and be idle or running.
//      A closed, errored, archived or unknown agent, a daemon that is down or a `paseo` that does not run, is red.
//   2. `orchestrator-tools.json` in the team folder (the plugin writes it when the session opens and on plugin load and team hooks) is
//      only evidence against: a record for this agent that lacks `task_send` is red. A missing, unreadable or other-agent record is
//      unknown, and the agent's Paseo state decides (a session that opened before the record existed works fine).
// A record can be stale: a binding lost after the last open (an opencode server restart) leaves the old record in place, so the dot can be
// green until the watchdog's repair reopens the session and writes a new one. Not visible from here.
import { execFile } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { TeamRef } from './locate';

export const TOOLS_FILE = 'orchestrator-tools.json';
export const TEAM_TOOL = 'task_send';
export const PASEO_POLL_MS = 20_000;
const INSPECT_MS = 8_000;
const ATTACH_MS = 150_000;

export interface Ran {
  code: number | null;
  stdout: string;
  stderr: string;
  /** The program did not start or timed out. */
  error?: string;
}
export type Run = (file: string, args: string[], timeoutMs: number) => Promise<Ran>;

export const run: Run = (file, args, timeoutMs) =>
  new Promise(resolve => {
    execFile(file, args, { timeout: timeoutMs, maxBuffer: 4_000_000 }, (error, stdout, stderr) => {
      if (!error) return resolve({ code: 0, stdout, stderr });
      const code = typeof (error as { code?: unknown }).code === 'number' ? ((error as { code: number }).code) : null;
      resolve({ code, stdout, stderr, ...(code === null ? { error: (error as { killed?: boolean }).killed ? 'timed out' : error.message } : {}) });
    });
  });

export interface PaseoState {
  ok: boolean;
  /** One or two words, the row's right edge. */
  label: string;
  detail: string;
}

const firstLine = (text: string): string => text.trim().split('\n')[0]?.trim() ?? '';

export function readToolsRecord(folder: string): { agentId?: string; tools?: string[] } | undefined {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(folder, TOOLS_FILE), 'utf8'));
    return raw && typeof raw === 'object' ? raw : undefined;
  } catch {
    return undefined;
  }
}

/** The state from what `paseo agent inspect` said and the tools record (undefined: none written). Pure. */
export function judge(inspected: Ran, agentId: string, record: { agentId?: string; tools?: string[] } | undefined): PaseoState {
  if (inspected.error) return { ok: false, label: 'unreachable', detail: `paseo did not answer: ${inspected.error}` };
  if (inspected.code !== 0) {
    const text = firstLine(inspected.stderr || inspected.stdout);
    return { ok: false, label: /not found|no agent/i.test(text) ? 'not found' : 'unreachable', detail: text || `paseo exited ${inspected.code}` };
  }
  let info: { Status?: unknown; Archived?: unknown };
  try {
    info = JSON.parse(inspected.stdout);
  } catch {
    return { ok: false, label: 'unreachable', detail: 'paseo agent inspect gave no JSON' };
  }
  if (info.Archived === true) return { ok: false, label: 'archived', detail: `the orchestrator ${agentId} is archived` };
  const status = String(info.Status ?? 'unknown');
  if (status !== 'idle' && status !== 'running') return { ok: false, label: status, detail: `the orchestrator ${agentId} is ${status}` };
  if (record && record.agentId === agentId && Array.isArray(record.tools) && !record.tools.includes(TEAM_TOOL)) {
    return { ok: false, label: 'no tools', detail: `the session was opened without the team tools (${TOOLS_FILE} lacks ${TEAM_TOOL})` };
  }
  return { ok: true, label: 'connected', detail: `bound to ${agentId}, ${status}${record?.agentId === agentId ? ', team tools present' : ''}` };
}

export async function probe(team: TeamRef, runIt: Run, paseo: string): Promise<PaseoState> {
  if (team.endedAt) return { ok: false, label: 'team ended', detail: `the team "${team.name}" has ended: its orchestrator is unbound` };
  if (!team.orchestratorAgentId) return { ok: false, label: 'not bound', detail: 'team.json names no Paseo agent for this session' };
  const inspected = await runIt(paseo, ['agent', 'inspect', team.orchestratorAgentId, '--json'], INSPECT_MS);
  return judge(inspected, team.orchestratorAgentId, readToolsRecord(team.folder));
}

/** What a failed `team attach` says, for a row: the failed checks, else the first line it printed. */
export function attachFailure(ran: Ran): string {
  try {
    const out = JSON.parse(ran.stdout);
    const failed = (Array.isArray(out?.checks) ? out.checks : []).filter((check: { ok?: boolean }) => check && check.ok === false);
    if (failed.length) return failed.map((check: { name?: string; detail?: string }) => `${check.name ?? 'check'}${check.detail ? `: ${check.detail}` : ''}`).join('; ');
  } catch {
    /* plain text */
  }
  return firstLine(ran.stderr) || firstLine(ran.stdout) || ran.error || `exit ${ran.code}`;
}

export interface Reconnect {
  ok: boolean;
  text: string;
  recovered: boolean;
}

/**
 * `agent-teams team attach --session <id>`; when it fails and says `--recover` (a closed orchestrator Paseo cannot reload), the user is
 * asked once more and `--recover` is added: that archives the orchestrator record and imports the session again.
 */
export async function reconnect(sessionID: string, runIt: Run, cli: string, confirmRecover: (why: string) => Promise<boolean>): Promise<Reconnect> {
  const attach = (extra: string[]) => runIt(cli, ['team', 'attach', '--session', sessionID, ...extra, '--json'], ATTACH_MS);
  const first = await attach([]);
  if (!first.error && first.code === 0) return { ok: true, text: 'reconnected', recovered: false };
  const why = attachFailure(first);
  if (first.error || !/--recover/.test(`${first.stderr} ${first.stdout}`)) return { ok: false, text: why, recovered: false };
  if (!(await confirmRecover(why))) return { ok: false, text: `not recovered: ${why}`, recovered: false };
  const second = await attach(['--recover']);
  if (!second.error && second.code === 0) return { ok: true, text: 'reconnected (recovered)', recovered: true };
  return { ok: false, text: `--recover failed: ${attachFailure(second)}`, recovered: true };
}

/** The Paseo row, as the sidebar draws it: a dot and the word Paseo; one short word at the right only while busy or when red. */
export function paseoRow(state: PaseoState | undefined, busy?: string): { glyph: string; tone: 'ok' | 'bad' | 'muted'; label: string; right: string } {
  if (busy) return { glyph: '◌', tone: 'muted', label: 'Paseo', right: 'reconnecting' };
  if (!state) return { glyph: '◌', tone: 'muted', label: 'Paseo', right: '' };
  return { glyph: '●', tone: state.ok ? 'ok' : 'bad', label: 'Paseo', right: state.ok ? '' : 'disconnected' };
}

/** What the confirm dialog behind a click says: why the dot is red (or that it is green), and what the click will run. */
export function reconnectMessage(state: PaseoState | undefined, sessionID: string): string {
  const why = !state ? 'Paseo has not been checked yet.' : state.ok ? `Paseo looks connected (${state.detail}).` : `Paseo is disconnected: ${state.detail}.`;
  return `${why}\n\nReconnect runs \`agent-teams team attach --session ${sessionID}\`; if that needs it, you are asked once more before \`--recover\`.`;
}

export interface MonitorOptions {
  run?: Run;
  paseo?: string;
  cli?: string;
  intervalMs?: number;
  /** Set false in tests: no timer, `check()` is called by hand. */
  background?: boolean;
}

/** One probe per watched session every 20 s, the reconnect, and what the sidebar needs to draw them. No Solid and no JSX. */
export class PaseoMonitor {
  private readonly runIt: Run;
  private readonly paseo: string;
  private readonly cli: string;
  private readonly states = new Map<string, { state?: PaseoState; busy?: string; last?: Reconnect }>();
  private readonly teams = new Map<string, { team: TeamRef; refs: number }>();
  private readonly listeners = new Set<() => void>();
  private timer?: ReturnType<typeof setInterval>;

  constructor(private readonly options: MonitorOptions = {}) {
    this.runIt = options.run ?? run;
    this.paseo = options.paseo ?? 'paseo';
    this.cli = options.cli ?? 'agent-teams';
  }

  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  }

  private emit(): void {
    for (const listener of this.listeners) listener();
  }

  get(sessionID: string): { state?: PaseoState; busy?: string; last?: Reconnect } {
    return this.states.get(sessionID) ?? {};
  }

  /** Starts watching a team's session (a sidebar is showing it); the returned function stops. The first probe runs at once. */
  watch(sessionID: string, team: TeamRef): () => void {
    const entry = this.teams.get(sessionID);
    if (entry) { entry.refs += 1; entry.team = team; } else this.teams.set(sessionID, { team, refs: 1 });
    if (!this.states.get(sessionID)?.state) void this.check(sessionID);
    if (this.options.background !== false && !this.timer) {
      this.timer = setInterval(() => { for (const id of this.teams.keys()) void this.check(id); }, this.options.intervalMs ?? PASEO_POLL_MS);
      this.timer.unref?.();
    }
    return () => {
      const current = this.teams.get(sessionID);
      if (!current || --current.refs > 0) return;
      this.teams.delete(sessionID);
      if (this.teams.size === 0 && this.timer) { clearInterval(this.timer); this.timer = undefined; }
    };
  }

  async check(sessionID: string): Promise<PaseoState | undefined> {
    const entry = this.teams.get(sessionID);
    if (!entry) return undefined;
    const state = await probe(entry.team, this.runIt, this.paseo);
    const current = this.states.get(sessionID) ?? {};
    this.states.set(sessionID, { ...current, state });
    this.emit();
    return state;
  }

  /** The reconnect: nothing runs unless `confirmStart` says yes; `confirmRecover` is asked only when `team attach` asks for `--recover`. */
  async reconnect(sessionID: string, confirmStart: () => Promise<boolean>, confirmRecover: (why: string) => Promise<boolean>): Promise<Reconnect | undefined> {
    if (this.get(sessionID).busy) return undefined;
    if (!(await confirmStart())) return undefined;
    const set = (patch: { busy?: string; last?: Reconnect }) => { this.states.set(sessionID, { ...this.get(sessionID), busy: undefined, ...patch }); this.emit(); };
    set({ busy: 'reconnecting…', last: undefined });
    let result: Reconnect;
    try {
      result = await reconnect(sessionID, this.runIt, this.cli, confirmRecover);
    } catch (error) {
      result = { ok: false, text: (error as Error).message, recovered: false };
    }
    set({ last: result });
    await this.check(sessionID);
    return result;
  }
}
