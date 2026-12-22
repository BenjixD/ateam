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
//
// What a probe costs: every `paseo` command is a new node process (about 0.14 s of CPU for `ls`, 0.25 s for `inspect`), and a machine has
// a TUI per session. So the agents are read with ONE `paseo ls -a -g --json` for all of them, and the answer is kept in a file in the
// agent-teams home that every TUI reuses while it is fresh (SHARED_TTL_MS): however many TUIs there are, the machine runs about one
// `paseo ls` per 30 s. A TUI whose terminal gets the focus refreshes at once (FOCUS_TTL_MS).
// Cheaper still, and first: the daemon keeps a record per agent in its home (`<home>/agents/<folder>/<agent id>.json`, with the last
// status and `archivedAt`), and a pid file. While that daemon's pid is alive, the agent's own record is read with no process spawned at
// all (readLocalAgent). Anything unexpected there (no pid file, no record, an unreadable one) falls through to the `ls` above.
import { execFile } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { TeamRef } from './locate';

export const TOOLS_FILE = 'orchestrator-tools.json';
export const TEAM_TOOL = 'task_send';
export const PASEO_POLL_MS = 30_000;
/** How long a probe made by any TUI is reused: shorter than the poll, so a TUI polling every 30 s still sees an answer under 50 s old. */
export const SHARED_TTL_MS = 20_000;
/** A terminal that gets the focus refreshes unless the last probe is younger than this. */
export const FOCUS_TTL_MS = 5_000;
export const AGENTS_FILE = 'paseo-agents.json';
const INSPECT_MS = 8_000;
const LIST_MS = 10_000;
const LOCK_STALE_MS = 15_000;
const LOCK_WAIT_MS = 4_000;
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

/** The plugin's CLI: the one named, else `ateam` and, when that program does not start (not installed), the `agent-teams` alias. */
export async function runCli(runIt: Run, cli: string | undefined, args: string[], timeoutMs: number): Promise<Ran> {
  if (cli) return runIt(cli, args, timeoutMs);
  const first = await runIt('ateam', args, timeoutMs);
  return first.error && /ENOENT/.test(first.error) ? runIt('agent-teams', args, timeoutMs) : first;
}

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
  return judgeAgent({ status: String(info.Status ?? 'unknown'), archived: info.Archived === true }, agentId, record);
}

/** The state of an agent that exists: archived, not idle or running, or lacking the team tools is red. Pure. */
function judgeAgent(entry: AgentEntry, agentId: string, record: { agentId?: string; tools?: string[] } | undefined): PaseoState {
  if (entry.archived) return { ok: false, label: 'archived', detail: `the orchestrator ${agentId} is archived` };
  const status = entry.status;
  if (status !== 'idle' && status !== 'running') return { ok: false, label: status, detail: `the orchestrator ${agentId} is ${status}` };
  if (record && record.agentId === agentId && Array.isArray(record.tools) && !record.tools.includes(TEAM_TOOL)) {
    return { ok: false, label: 'no tools', detail: `the session was opened without the team tools (${TOOLS_FILE} lacks ${TEAM_TOOL})` };
  }
  return { ok: true, label: 'connected', detail: `bound to ${agentId}, ${status}${record?.agentId === agentId ? ', team tools present' : ''}` };
}

export interface AgentEntry {
  status: string;
  archived: boolean;
}

/** What one `paseo ls` said, as the TUIs share it. `error` is the failure itself, kept so a daemon that is down is not asked by every TUI. */
export interface AgentsRead {
  at: number;
  agents?: Record<string, AgentEntry>;
  error?: { label: string; detail: string };
}

/** The shared file of the agents, in the agent-teams home (the folder above the teams). */
export const agentsFile = (teamsDir: string): string => path.join(path.dirname(teamsDir), AGENTS_FILE);

export interface SharedProbe {
  /** The Paseo home to read the agent's own record from (`~/.paseo`), with no spawn. Unset: not read. */
  local?: string;
  file: string;
  /** Reuse a read at most this old (ms). */
  ttlMs: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

const pause = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

export const paseoHome = (env: NodeJS.ProcessEnv = process.env): string => env.PASEO_HOME || path.join(os.homedir(), '.paseo');

const recordFiles = new Map<string, string>();

/** One agent as the daemon keeps it on disk, while that daemon runs. undefined: not known from here (ask `paseo`). */
export function readLocalAgent(home: string, agentId: string): AgentEntry | undefined {
  try {
    const pid = Number(JSON.parse(fs.readFileSync(path.join(home, 'paseo.pid'), 'utf8')).pid);
    if (!Number.isInteger(pid) || pid <= 0) return undefined;
    process.kill(pid, 0);
  } catch {
    return undefined;
  }
  const dir = path.join(home, 'agents');
  const find = (): string | undefined => {
    try {
      for (const folder of fs.readdirSync(dir)) {
        const file = path.join(dir, folder, `${agentId}.json`);
        if (fs.existsSync(file)) return file;
      }
    } catch {
      /* no agents folder */
    }
    return undefined;
  };
  const key = `${dir}\0${agentId}`;
  for (const file of [recordFiles.get(key), undefined]) {
    const at = file ?? find();
    if (!at) return undefined;
    try {
      const record = JSON.parse(fs.readFileSync(at, 'utf8')) as { id?: unknown; lastStatus?: unknown; archivedAt?: unknown };
      if (record.id !== agentId || typeof record.lastStatus !== 'string') return undefined;
      recordFiles.set(key, at);
      return { status: record.lastStatus, archived: typeof record.archivedAt === 'string' && record.archivedAt.length > 0 };
    } catch {
      recordFiles.delete(key);
    }
  }
  return undefined;
}

function readShared(file: string): AgentsRead | undefined {
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    return raw && typeof raw.at === 'number' && (raw.agents || raw.error) ? (raw as AgentsRead) : undefined;
  } catch {
    return undefined;
  }
}

function writeShared(file: string, read: AgentsRead): void {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(read));
    fs.renameSync(tmp, file);
  } catch {
    /* an unwritable file only means nothing is shared */
  }
}

function takeLock(lock: string, now: number): boolean {
  try {
    fs.writeFileSync(lock, String(process.pid), { flag: 'wx' });
    return true;
  } catch {
    try {
      if (now - fs.statSync(lock).mtimeMs > LOCK_STALE_MS) { fs.rmSync(lock, { force: true }); fs.writeFileSync(lock, String(process.pid), { flag: 'wx' }); return true; }
    } catch {
      /* taken, or gone: not ours */
    }
    return false;
  }
}

/** The agents of `ls -a -g --json`: id, status, archived. undefined when the output is not a list (an older paseo): the caller asks `inspect`. */
export function parseAgentList(stdout: string): Record<string, AgentEntry> | undefined {
  let list: unknown;
  try {
    list = JSON.parse(stdout);
  } catch {
    return undefined;
  }
  if (!Array.isArray(list)) return undefined;
  const agents: Record<string, AgentEntry> = {};
  for (const item of list as Array<{ id?: unknown; status?: unknown; archivedAt?: unknown }>) {
    if (typeof item?.id === 'string') agents[item.id] = { status: String(item.status ?? 'unknown'), archived: item.archivedAt != null };
  }
  return agents;
}

/**
 * The agents as Paseo has them: the shared file when it is fresh, else one `paseo ls -a -g --json` (one TUI at a time: the others wait for
 * its answer in the file) written for the next. undefined: this paseo does not list the way parseAgentList reads.
 */
export async function readAgents(runIt: Run, paseo: string, shared: SharedProbe): Promise<AgentsRead | undefined> {
  const now = shared.now ?? Date.now;
  const sleep = shared.sleep ?? pause;
  const fresh = (): AgentsRead | undefined => {
    const read = readShared(shared.file);
    return read && now() - read.at < shared.ttlMs && now() >= read.at - 1000 ? read : undefined;
  };
  const cached = fresh();
  if (cached) return cached;
  const lock = `${shared.file}.lock`;
  let held = takeLock(lock, now());
  for (let waited = 0; !held && waited < LOCK_WAIT_MS; waited += 250) {
    await sleep(250);
    const made = fresh();
    if (made) return made;
    held = takeLock(lock, now());
  }
  try {
    const ran = await runIt(paseo, ['ls', '-a', '-g', '--json'], LIST_MS);
    if (ran.error) return finish(shared.file, now, { label: 'unreachable', detail: `paseo did not answer: ${ran.error}` });
    if (ran.code !== 0) return finish(shared.file, now, { label: 'unreachable', detail: firstLine(ran.stderr || ran.stdout) || `paseo exited ${ran.code}` });
    const agents = parseAgentList(ran.stdout);
    if (!agents) return undefined;
    const read: AgentsRead = { at: now(), agents };
    writeShared(shared.file, read);
    return read;
  } finally {
    if (held) fs.rmSync(lock, { force: true });
  }
}

function finish(file: string, now: () => number, error: { label: string; detail: string }): AgentsRead {
  const read: AgentsRead = { at: now(), error };
  writeShared(file, read);
  return read;
}

/** The state of one agent from a read of the list. Pure. */
export function judgeListed(read: AgentsRead, agentId: string, record: { agentId?: string; tools?: string[] } | undefined): PaseoState {
  if (read.error) return { ok: false, ...read.error };
  const entry = read.agents?.[agentId];
  if (!entry) return { ok: false, label: 'not found', detail: `the orchestrator ${agentId} is not known to Paseo` };
  return judgeAgent(entry, agentId, record);
}

/** One probe. With `shared` the agents come from the shared list (one `paseo ls` for all TUIs); without it, or when the list cannot be read, `paseo agent inspect <agent>`. */
export async function probe(team: TeamRef, runIt: Run, paseo: string, shared?: SharedProbe): Promise<PaseoState> {
  if (!team.orchestratorAgentId) return { ok: false, label: 'not bound', detail: 'team.json names no Paseo agent for this session' };
  if (shared?.local && shared.ttlMs > 0) {
    const entry = readLocalAgent(shared.local, team.orchestratorAgentId);
    if (entry) return judgeAgent(entry, team.orchestratorAgentId, readToolsRecord(team.folder));
  }
  if (shared) {
    const read = await readAgents(runIt, paseo, shared);
    if (read) return judgeListed(read, team.orchestratorAgentId, readToolsRecord(team.folder));
  }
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
 * `ateam team attach --session <id>` (`agent-teams` where only the alias is installed); when it fails and says `--recover` (a closed orchestrator Paseo cannot reload), the user is
 * asked once more and `--recover` is added: that archives the orchestrator record and imports the session again.
 */
export async function reconnect(sessionID: string, runIt: Run, cli: string | undefined, confirmRecover: (why: string) => Promise<boolean>): Promise<Reconnect> {
  const attach = (extra: string[]) => runCli(runIt, cli, ['team', 'attach', '--session', sessionID, ...extra, '--json'], ATTACH_MS);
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
  return `${why}\n\nReconnect runs \`ateam team attach --session ${sessionID}\`; if that needs it, you are asked once more before \`--recover\`.`;
}

export interface MonitorOptions {
  run?: Run;
  /** The file the TUIs share their `paseo ls` in (`agentsFile`). Unset: no sharing, one `paseo agent inspect` per probe. */
  sharedFile?: string;
  /** The Paseo home whose agent records are read with no spawn (`paseoHome()`); with `sharedFile`. */
  localHome?: string;
  paseo?: string;
  cli?: string;
  intervalMs?: number;
  /** Set false in tests: no timer, `check()` is called by hand. */
  background?: boolean;
}

/** One probe per watched session every 30 s (the list shared with the other TUIs), the reconnect, and what the sidebar needs to draw them. No Solid and no JSX. */
export class PaseoMonitor {
  private readonly runIt: Run;
  private readonly paseo: string;
  private readonly cli: string | undefined;
  private readonly sharedFile?: string;
  private readonly localHome?: string;
  private readonly states = new Map<string, { state?: PaseoState; busy?: string; last?: Reconnect }>();
  private readonly teams = new Map<string, { team: TeamRef; refs: number }>();
  private readonly listeners = new Set<() => void>();
  private timer?: ReturnType<typeof setInterval>;

  constructor(private readonly options: MonitorOptions = {}) {
    this.runIt = options.run ?? run;
    this.paseo = options.paseo ?? 'paseo';
    this.cli = options.cli;
    this.sharedFile = options.sharedFile;
    this.localHome = options.localHome;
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

  /** Probes one watched session. `ttlMs` is how old a probe another TUI made may be and still do (0: ask Paseo now, as after a reconnect). */
  async check(sessionID: string, ttlMs: number = SHARED_TTL_MS): Promise<PaseoState | undefined> {
    const entry = this.teams.get(sessionID);
    if (!entry) return undefined;
    let state: PaseoState;
    try {
      state = await probe(entry.team, this.runIt, this.paseo, this.sharedFile ? { file: this.sharedFile, ttlMs, ...(this.localHome ? { local: this.localHome } : {}) } : undefined);
    } catch (error) {
      state = { ok: false, label: 'unreachable', detail: (error as Error).message };
    }
    const current = this.states.get(sessionID) ?? {};
    this.states.set(sessionID, { ...current, state });
    this.emit();
    return state;
  }

  /** The terminal got the focus: every watched session is probed again, unless the last probe is a few seconds old. */
  refreshNow(): void {
    for (const id of this.teams.keys()) void this.check(id, FOCUS_TTL_MS);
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
    await this.check(sessionID, 0);
    return result;
  }
}
