// The hung-member census (G11, slice S-A). Paseo reports a member `running` for as long as its turn lasts, and `updatedAt` does not move
// during a long tool call (measured: a turn of several minutes with many tool calls left it unchanged), so a member stuck on a child
// (a `vitest` or `gh` that waits for hours) looks the same as one that works. After one turn has run `HUNG_AFTER_MS` the plugin looks
// at what runs under the member's worktree and tells the user and the orchestrator, once per episode, what the member waits on.
// It only reads (`ps`, `lsof`) and only tells: it never kills, reloads or replaces anything, and no agent or model turn is involved.
// Own design for the team (the process view of the pstack idea), not pstack text; pinned reading: aa9d1df.
import { execFile } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { basename, sep } from 'node:path';

/** A turn that has run this long, with nothing moving, is flagged. */
export const HUNG_AFTER_MS = 30 * 60_000;
export interface CensusProcess {
  pid: number;
  ppid: number;
  /** Seconds since it started. */
  ageSec: number;
  /** Average CPU use over its life, in percent (what `ps` reports). */
  cpuPercent: number;
  /** CPU seconds it has used in all. */
  cpuSec: number;
  command: string;
}

/** What runs under a worktree: processes whose directory is in it, and their descendants. The member's own harness is not one. */
export interface Census {
  processes: CensusProcess[];
}

/** Runs a command and gives its output; the default runs the real one with a short timeout. Tests give a table instead. */
export type Run = (file: string, args: string[]) => Promise<string>;

export const run: Run = (file, args) =>
  new Promise((resolve, reject) => {
    execFile(file, args, { timeout: 8_000, maxBuffer: 16 * 1024 * 1024 }, (error, stdout) => {
      // lsof exits 1 when some process could not be read: its output is still what it found.
      if (error && !stdout) reject(error);
      else resolve(stdout);
    });
  });

/** `ps` elapsed or CPU time: `[[dd-]hh:]mm:ss[.cc]`, in seconds. */
export function parseEtime(text: string): number {
  const [days, rest] = text.includes('-') ? text.split('-') : ['0', text];
  const parts = rest!.split(':').map(Number);
  const [h = 0, m = 0, s = 0] = parts.length === 3 ? parts : [0, ...parts];
  return Number(days) * 86_400 + h * 3_600 + m * 60 + s;
}

export function parsePs(text: string): CensusProcess[] {
  const found: CensusProcess[] = [];
  for (const line of text.split('\n')) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+([\d.]+)\s+(\S+)\s+(.*)$/.exec(line);
    if (!match) continue;
    found.push({ pid: Number(match[1]), ppid: Number(match[2]), ageSec: parseEtime(match[3]!), cpuPercent: Number(match[4]), cpuSec: parseEtime(match[5]!), command: match[6]!.trim() });
  }
  return found;
}

/** `lsof -a -d cwd -Fpn`: `p<pid>` then `n<directory>` lines; gives the directory of each process. */
export function parseLsof(text: string): Map<number, string> {
  const cwds = new Map<number, string>();
  let pid: number | undefined;
  for (const line of text.split('\n')) {
    if (line.startsWith('p')) pid = Number(line.slice(1));
    else if (line.startsWith('n') && pid !== undefined) cwds.set(pid, line.slice(1));
  }
  return cwds;
}

/** The programs that carry the member's own turn (their directory is the worktree, and they are not what it waits on). */
const HARNESS = /^(opencode|claude|codex|\.opencode|paseo)$/;

/** The census's own `ps` and `lsof`. */
const OWN = /^(ps -axo pid=|lsof -a -d cwd)/;

const within = (directory: string, worktree: string) => directory === worktree || directory.startsWith(worktree + sep);

function realOrSame(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

/**
 * What runs under `worktree` and was started at most `sinceSec` seconds ago (the turn's start: a server the harness started before the
 * turn, such as an MCP server, is not what the turn waits on). Undefined when `ps` or `lsof` cannot be run.
 */
export async function census(worktree: string, options: { sinceSec: number; run?: Run }): Promise<Census | undefined> {
  const exec = options.run ?? run;
  let table: CensusProcess[];
  let cwds: Map<number, string>;
  try {
    [table, cwds] = await Promise.all([exec('ps', ['-axo', 'pid=,ppid=,etime=,%cpu=,time=,command=']).then(parsePs), exec('lsof', ['-a', '-d', 'cwd', '-Fpn']).then(parseLsof)]);
  } catch {
    return undefined;
  }
  const roots = [worktree, realOrSame(worktree)];
  const byParent = new Map<number, CensusProcess[]>();
  for (const process of table) byParent.set(process.ppid, [...(byParent.get(process.ppid) ?? []), process]);
  const under = new Map<number, CensusProcess>();
  const visit = (process: CensusProcess) => {
    if (under.has(process.pid)) return;
    under.set(process.pid, process);
    for (const child of byParent.get(process.pid) ?? []) visit(child);
  };
  for (const process of table) {
    const directory = cwds.get(process.pid);
    if (directory !== undefined && roots.some(root => within(directory, root))) visit(process);
  }
  const processes = [...under.values()].filter(p => !HARNESS.test(basename(p.command.split(/\s+/)[0] ?? '')) && !OWN.test(p.command) && p.ageSec <= options.sinceSec);
  return { processes };
}

/** What the member waits on: the oldest process that has nothing under it (a leaf), or undefined when nothing runs. */
export function blocker(found: Census): CensusProcess | undefined {
  const parents = new Set(found.processes.map(p => p.ppid));
  const leaves = found.processes.filter(p => !parents.has(p.pid));
  return [...(leaves.length ? leaves : found.processes)].sort((a, b) => b.ageSec - a.ageSec || a.pid - b.pid)[0];
}

export function duration(seconds: number): string {
  const minutes = Math.round(seconds / 60);
  return minutes >= 120 ? `${Math.floor(minutes / 60)} h${minutes % 60 ? ` ${minutes % 60} min` : ''}` : `${Math.max(minutes, 1)} min`;
}

/**
 * The name of a process: its executable's basename, from the process table, and nothing else of the command line. Arguments (tokens, URLs,
 * paths, script names, messages) are never read out, because the line goes to the log, the orchestrator and the user's inbox.
 */
export function programOf(command: string): string {
  return basename(command.split(/\s+/)[0] ?? '').replace(/[^\w.+-]/g, '').slice(0, 40) || 'a process';
}

/**
 * One line, as told to the orchestrator and the user: how long the turn has run, and the oldest process under its worktree. It is what
 * runs there, not proof that the member waits on it (a process whose directory is in the worktree is only a candidate), and the command's
 * arguments are left out.
 */
export function hungLine(label: string, runningSec: number, found: Census | undefined): string {
  const head = `${label} has been in one turn for ${duration(runningSec)} with no change`;
  const first = found ? blocker(found) : undefined;
  if (!found || !first) return `${head}.`;
  const more = found.processes.length - 1;
  return `${head}. The oldest process under its worktree is ${programOf(first.command)} (pid ${first.pid}, running ${duration(first.ageSec)}, ${first.cpuPercent.toFixed(1)} % CPU on average, ${Math.round(first.cpuSec)} s CPU in all)${more > 0 ? `, with ${more} more` : ''}. It may be working: nothing was stopped.`;
}

export interface HungDeps {
  now: () => number;
  census?: typeof census;
  run?: Run;
  /** Told once per turn: the member, the turn and the line. */
  tell: (who: { label: string; teamId: string; agentId: string; turnStartedAt: number }, line: string) => void | Promise<void>;
  /** What was told about a member no longer holds (a new turn began, it was forgotten, or `ended`): a reader of the record stops showing it. */
  cleared?: (teamId: string, label: string) => void;
  log?: (message: string) => void;
  afterMs?: number;
}

export interface TurnState {
  running: boolean;
  /** When the turn began (ms): the later of Paseo's `updatedAt` and the last turn the plugin saw. */
  turnStartedAt: number | undefined;
}

/**
 * Decides, member by member, when the census is taken and told. Reads and tells; has no way to stop a process or an agent. A turn is told
 * at most once, and only when it is still the same running turn after the census was read (the census takes about a second, and the
 * member may have moved on in that time).
 */
export class HungWatch {
  private readonly told = new Map<string, string>();

  constructor(private readonly deps: HungDeps) {}

  /**
   * After `afterMs` of one turn the census is taken (the turn is claimed first, so overlapping checks tell it once). When it holds a process, `again()` (the member's state read anew) must still show the
   * same agent in the same running turn; then the line is told, once. With nothing running under the worktree, or `ps` unreadable, the line
   * is only logged: a long model call is not a hung process, and nobody is bothered for it.
   */
  async check(who: { label: string; teamId: string; agentId: string; worktree: string }, state: TurnState, again: () => Promise<{ agentId: string } & TurnState>): Promise<'told' | 'quiet' | 'none'> {
    const id = `${who.teamId}/${who.label}`;
    const now = this.deps.now();
    // A member that is not running (idle, or waiting on a permission) keeps its record: it is the same turn when it runs on, and a reported
    // turn stays reported until a new one starts. Only a turn that is young again (a new one began) forgets it.
    if (!state.running || state.turnStartedAt === undefined) return 'none';
    if (now - state.turnStartedAt < (this.deps.afterMs ?? HUNG_AFTER_MS)) {
      this.told.delete(id);
      this.deps.cleared?.(who.teamId, who.label);
      return 'none';
    }
    const turn = `${who.agentId}|${state.turnStartedAt}`;
    // The turn is claimed here, before anything is awaited: a second check that overlaps this one (a sweep and a send, a close hook) finds it taken.
    if (this.told.get(id) === turn) return 'quiet';
    this.told.set(id, turn);
    const release = () => { if (this.told.get(id) === turn) this.told.delete(id); };
    try {
      const runningSec = Math.round((now - state.turnStartedAt) / 1000);
      const found = await (this.deps.census ?? census)(who.worktree, { sinceSec: runningSec + 60, ...(this.deps.run ? { run: this.deps.run } : {}) });
      const line = hungLine(who.label, runningSec, found);
      if (!found || !blocker(found)) {
        this.deps.log?.(`${line} (nothing to tell: no process under its worktree${found ? '' : ', or ps and lsof could not be read'})`);
        release();
        return 'quiet';
      }
      const latest = await again();
      if (latest.agentId !== who.agentId || !latest.running || latest.turnStartedAt !== state.turnStartedAt) {
        release();
        return 'none';
      }
      this.deps.log?.(line);
      await this.deps.tell({ label: who.label, teamId: who.teamId, agentId: who.agentId, turnStartedAt: state.turnStartedAt }, line);
      return 'told';
    } catch (error) {
      release();
      throw error;
    }
  }

  /** The member's turn is over (it is idle, closed or gone): what was told about it is cleared; a new turn is told on its own. */
  ended(teamId: string, label: string): void {
    this.deps.cleared?.(teamId, label);
  }

  /** The member is gone (retired, replaced, team ended). */
  forget(teamId: string, label: string): void {
    this.told.delete(`${teamId}/${label}`);
    this.deps.cleared?.(teamId, label);
  }
}
