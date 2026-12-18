// The shared store behind every section: one watcher per team folder, one 3 s tick, one GitHub poller. No Solid and no JSX here:
// the plugin bridges `onChange` to a signal, and a render only reads `view()`.
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { GhPr } from './derive';
import { pollPrs, runGh, type GhRunner } from './github';
import { defaultTeamsDir, loadTeams, teamForSession, type TeamRef } from './locate';
import { parseSnapshot, type SnapshotRead } from './snapshot';

export const DEFAULT_GH_INTERVAL_MS = 30 * 60_000;
/** A shorter interval in the options is raised to this: a typo must not turn the poll into a flood. */
export const MIN_GH_INTERVAL_MS = 5 * 60_000;
const TICK_MS = 3_000;
const CLOCK_MS = 30_000;
const DEBOUNCE_MS = 300;

/** The last successful poll of a team, kept across restarts so a restart does not poll again inside the interval. */
export interface PollCache {
  fetchedAt: number;
  lastPollAt: number;
  prs: Record<string, GhPr>;
}

export interface CoreOptions {
  teamsDir?: string;
  /** At most one GitHub poll per team in this many ms, however often the snapshot changes. */
  ghIntervalMs?: number;
  runGh?: GhRunner;
  now?: () => number;
  cache?: { load(teamId: string): PollCache | undefined; save(teamId: string, cache: PollCache): void };
  /** Set false in tests: no timers and no fs.watch, `tick()` is called by hand. */
  background?: boolean;
  log?: (message: string) => void;
}

export interface TeamView {
  team: TeamRef;
  snapshot: SnapshotRead;
  prs: Record<string, GhPr>;
  /** When the PR data was fetched (ms), if ever. */
  prsFetchedAt?: number;
  prsError?: string;
  polling: boolean;
  /** When the next automatic poll is due (ms); undefined with nothing tracked. */
  nextPollAt?: number;
  now: number;
}

interface Entry {
  team: TeamRef;
  refs: number;
  text?: string;
  snapshot: SnapshotRead;
  statKey?: string;
  watcher?: fs.FSWatcher;
  debounce?: ReturnType<typeof setTimeout>;
  prs: Record<string, GhPr>;
  fetchedAt?: number;
  lastPollAt?: number;
  error?: string;
  polling: boolean;
  lastClock: number;
}

export class Core {
  private readonly teamsDir: string;
  private readonly ghIntervalMs: number;
  private readonly run: GhRunner;
  private readonly clock: () => number;
  private readonly background: boolean;
  private readonly log: (message: string) => void;
  private readonly listeners = new Set<() => void>();
  private readonly entries = new Map<string, Entry>();
  private teams: TeamRef[] = [];
  private rootWatcher?: fs.FSWatcher;
  private rootDebounce?: ReturnType<typeof setTimeout>;
  private timer?: ReturnType<typeof setInterval>;

  constructor(private readonly options: CoreOptions = {}) {
    this.teamsDir = options.teamsDir ?? defaultTeamsDir();
    this.ghIntervalMs = Number.isFinite(options.ghIntervalMs) && options.ghIntervalMs! > 0 ? Math.max(options.ghIntervalMs!, MIN_GH_INTERVAL_MS) : DEFAULT_GH_INTERVAL_MS;
    this.run = options.runGh ?? runGh;
    this.clock = options.now ?? Date.now;
    this.background = options.background !== false;
    this.log = options.log ?? (() => {});
  }

  start(): void {
    this.rescan();
    if (!this.background) return;
    // Under the teams folder a team writes its tasks, events and metrics all the time: only a team.json (or a team folder that appears or
    // goes) can change which session has a team, so the rest does not make every TUI read every team.json again.
    const rescan = (_event?: string, name?: string | Buffer | null) => {
      if (typeof name === 'string' && name.includes(path.sep) && path.basename(name) !== 'team.json') return;
      clearTimeout(this.rootDebounce);
      this.rootDebounce = setTimeout(() => this.rescan(), DEBOUNCE_MS);
    };
    try {
      this.rootWatcher = fs.watch(this.teamsDir, { recursive: true }, rescan);
    } catch {
      try {
        this.rootWatcher = fs.watch(this.teamsDir, rescan);
      } catch (error) {
        this.log(`cannot watch ${this.teamsDir}: ${(error as Error).message}`);
      }
    }
  }

  stop(): void {
    this.rootWatcher?.close();
    clearTimeout(this.rootDebounce);
    clearInterval(this.timer);
    this.timer = undefined;
    for (const entry of this.entries.values()) this.close(entry);
    this.entries.clear();
    this.listeners.clear();
  }

  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private notify(): void {
    for (const listener of [...this.listeners]) listener();
  }

  rescan(): void {
    const before = JSON.stringify(this.teams);
    this.teams = loadTeams(this.teamsDir);
    if (JSON.stringify(this.teams) !== before) this.notify();
  }

  teamFor(sessionID: string): TeamRef | undefined {
    return teamForSession(this.teams, sessionID);
  }

  /** Starts following the session's team (watcher, tick, poller) until the returned function is called. A session with no team follows nothing. */
  attach(sessionID: string): () => void {
    const team = this.teamFor(sessionID);
    if (!team) return () => {};
    let entry = this.entries.get(team.id);
    if (!entry) {
      entry = { team, refs: 0, snapshot: { ok: false, reason: 'missing' }, prs: {}, polling: false, lastClock: this.clock() };
      const cached = this.options.cache?.load(team.id);
      if (cached) Object.assign(entry, { prs: cached.prs, fetchedAt: cached.fetchedAt, lastPollAt: cached.lastPollAt });
      this.entries.set(team.id, entry);
      this.open(entry);
    }
    entry.refs++;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      entry.refs--;
      if (entry.refs > 0) return;
      this.close(entry);
      this.entries.delete(team.id);
      if (this.entries.size === 0) {
        clearInterval(this.timer);
        this.timer = undefined;
      }
    };
  }

  private open(entry: Entry): void {
    this.readSnapshot(entry);
    if (!this.background) return;
    try {
      entry.watcher = fs.watch(entry.team.folder, (_event, name) => {
        if (name && name !== 'snapshot.json') return;
        clearTimeout(entry.debounce);
        entry.debounce = setTimeout(() => this.readSnapshot(entry), DEBOUNCE_MS);
      });
    } catch (error) {
      this.log(`cannot watch ${entry.team.folder}: ${(error as Error).message}`);
    }
    this.timer ??= setInterval(() => this.tick(), TICK_MS);
  }

  private close(entry: Entry): void {
    entry.watcher?.close();
    clearTimeout(entry.debounce);
  }

  private file(entry: Entry): string {
    return path.join(entry.team.folder, 'snapshot.json');
  }

  private readSnapshot(entry: Entry): void {
    let text: string | undefined;
    try {
      text = fs.readFileSync(this.file(entry), 'utf8');
    } catch {
      text = undefined;
    }
    if (text === entry.text && entry.statKey !== undefined) return;
    entry.text = text;
    entry.statKey = this.statKey(entry);
    entry.snapshot = text === undefined ? { ok: false, reason: 'missing' } : this.ownTeam(entry, parseSnapshot(text));
    this.notify();
    this.maybePoll(entry);
  }

  /** A session shows only its own team: a file whose `team.id` is another team's is refused, whatever folder it was found in. */
  private ownTeam(entry: Entry, read: SnapshotRead): SnapshotRead {
    if (!read.ok || read.snapshot.team.id === entry.team.id) return read;
    return { ok: false, reason: 'invalid', detail: `the file is for team ${read.snapshot.team.id || '(none)'}, not ${entry.team.id}` };
  }

  private statKey(entry: Entry): string {
    try {
      const stat = fs.statSync(this.file(entry));
      return `${stat.mtimeMs}:${stat.size}`;
    } catch {
      return 'none';
    }
  }

  /** The 3 s tick: a changed snapshot file the watcher missed, the 30 s clock that ages the labels, and the poll when it is due. */
  tick(): void {
    const now = this.clock();
    for (const entry of this.entries.values()) {
      if (this.statKey(entry) !== entry.statKey) this.readSnapshot(entry);
      if (now - entry.lastClock >= CLOCK_MS) {
        entry.lastClock = now;
        this.notify();
      }
      this.maybePoll(entry);
    }
  }

  private due(entry: Entry): boolean {
    return entry.lastPollAt === undefined || this.clock() - entry.lastPollAt >= this.ghIntervalMs;
  }

  private maybePoll(entry: Entry): void {
    if (entry.polling || !entry.snapshot.ok || entry.snapshot.snapshot.trackedPRs.length === 0 || !this.due(entry)) return;
    void this.poll(entry);
  }

  private async poll(entry: Entry): Promise<void> {
    if (entry.polling || !entry.snapshot.ok) return;
    const tracked = entry.snapshot.snapshot.trackedPRs;
    entry.polling = true;
    entry.lastPollAt = this.clock();
    this.notify();
    try {
      const result = await pollPrs(tracked, this.run);
      const urls = new Set(tracked.map(pr => pr.url));
      const merged = Object.fromEntries(Object.entries({ ...entry.prs, ...result.prs }).filter(([url]) => urls.has(url)));
      entry.prs = merged;
      entry.error = result.errors.join('; ') || undefined;
      if (result.errors.length < new Set(tracked.map(pr => pr.repo)).size) entry.fetchedAt = this.clock();
      this.options.cache?.save(entry.team.id, { fetchedAt: entry.fetchedAt ?? 0, lastPollAt: entry.lastPollAt ?? 0, prs: entry.prs });
    } catch (error) {
      entry.error = (error as Error).message;
    } finally {
      entry.polling = false;
      this.notify();
    }
  }

  /** The refresh command: polls now, whatever the interval says. */
  async refresh(sessionID: string): Promise<void> {
    const team = this.teamFor(sessionID);
    const entry = team && this.entries.get(team.id);
    if (entry) await this.poll(entry);
  }

  view(sessionID: string): TeamView | undefined {
    const team = this.teamFor(sessionID);
    if (!team) return undefined;
    const entry = this.entries.get(team.id);
    const now = this.clock();
    if (!entry) return { team, snapshot: { ok: false, reason: 'missing' }, prs: {}, polling: false, now };
    const tracking = entry.snapshot.ok && entry.snapshot.snapshot.trackedPRs.length > 0;
    return {
      team,
      snapshot: entry.snapshot,
      prs: entry.prs,
      prsFetchedAt: entry.fetchedAt,
      prsError: entry.error,
      polling: entry.polling,
      nextPollAt: tracking ? (entry.lastPollAt ?? now) + this.ghIntervalMs : undefined,
      now,
    };
  }
}
