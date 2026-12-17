import { repoQueryArgs, parseRepoAnswer, unknownStatus } from './query';
import type { PrState, PrStatus, RunGh, TrackedPr } from './types';

export interface PrStoreDeps {
  /** The snapshot's trackedPRs, as they are now. The store asks about these PRs and no others. */
  tracked: () => TrackedPr[];
  runGh: RunGh;
  /** The time between polls (options.ts: 30 minutes by default). */
  pollMs: number;
  now?: () => number;
  /** Calls `fn` every `ms` until the returned function is called. Default: setInterval. */
  every?: (fn: () => void, ms: number) => () => void;
  /** A repo that has PRs not fetched yet is fetched on `trackedChanged`, but not more often than this per repo. */
  minGapMs?: number;
}

const hostOf = (url: string): string | undefined => { try { return new URL(url).host; } catch { return undefined; } };

/**
 * The statuses of the team's tracked PRs. Nothing here runs in a render: the sidebar reads `getState()` and subscribes.
 * GitHub is asked once per repo (one GraphQL call naming the tracked PR numbers) every `pollMs`, when `refresh()` is called,
 * and for a repo with a newly tracked PR (at most once a minute per repo).
 */
export class PrStore {
  private readonly now: () => number;
  private readonly minGapMs: number;
  private statuses = new Map<string, PrStatus>();
  private fetchedAt: Record<string, number> = {};
  private errors: Record<string, string> = {};
  private lastAttempt: Record<string, number> = {};
  private busy = new Set<string>();
  private inflight: Promise<void> | null = null;
  private listeners = new Set<() => void>();
  private cancelTimer: (() => void) | null = null;
  private stopped = false;
  private cached: PrState | null = null;

  constructor(private readonly deps: PrStoreDeps) {
    this.now = deps.now ?? Date.now;
    this.minGapMs = deps.minGapMs ?? 60_000;
  }

  /** Fetches now, then every `pollMs`. */
  start(): void {
    this.stopped = false;
    void this.refresh();
    const every = this.deps.every ?? ((fn, ms) => { const t = setInterval(fn, ms); return () => clearInterval(t); });
    this.cancelTimer = every(() => { void this.refresh(); }, this.deps.pollMs);
  }

  stop(): void {
    this.stopped = true;
    this.cancelTimer?.();
    this.cancelTimer = null;
    this.listeners.clear();
  }

  subscribe(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => { this.listeners.delete(fn); };
  }

  getState(): PrState {
    if (!this.cached) {
      this.cached = {
        prs: this.deps.tracked().map(pr => ({ ...(this.statuses.get(pr.url) ?? unknownStatus(pr)), member: pr.member })),
        fetchedAt: { ...this.fetchedAt },
        errors: { ...this.errors },
        refreshing: this.busy.size > 0,
      };
    }
    return this.cached;
  }

  /** The manual refresh: every repo that has a tracked PR, now. Concurrent calls share one run. */
  refresh(): Promise<void> {
    if (this.inflight) return this.inflight;
    const run = this.fetchRepos(this.repos()).finally(() => { if (this.inflight === run) this.inflight = null; });
    this.inflight = run;
    return run;
  }

  /** Call when the snapshot changed: repos with a PR that has no status yet are fetched (rate-limited); others wait for the next poll. */
  trackedChanged(): void {
    this.changed();
    const tracked = this.deps.tracked();
    const due = new Set<string>();
    for (const pr of tracked) {
      if (this.statuses.has(pr.url) || this.busy.has(pr.repo)) continue;
      if (this.now() - (this.lastAttempt[pr.repo] ?? -Infinity) >= this.minGapMs) due.add(pr.repo);
    }
    if (due.size > 0) void this.fetchRepos([...due]);
  }

  private repos(): string[] {
    return [...new Set(this.deps.tracked().map(pr => pr.repo))];
  }

  private changed(): void {
    this.cached = null;
    if (!this.stopped) for (const fn of [...this.listeners]) fn();
  }

  private async fetchRepos(repos: string[]): Promise<void> {
    const todo = repos.filter(r => !this.busy.has(r));
    for (const r of todo) { this.busy.add(r); this.lastAttempt[r] = this.now(); }
    if (todo.length > 0) this.changed();
    await Promise.all(todo.map(async repo => {
      const tracked = this.deps.tracked().filter(pr => pr.repo === repo);
      try {
        if (tracked.length === 0) return;
        const host = hostOf(tracked[0].url);
        const answer = await this.deps.runGh(repoQueryArgs(repo, tracked.map(pr => pr.number), host));
        for (const status of parseRepoAnswer(answer, tracked)) this.statuses.set(status.url, status);
        this.fetchedAt[repo] = this.now();
        delete this.errors[repo];
      } catch (error) {
        this.errors[repo] = error instanceof Error ? error.message.split('\n')[0] : String(error);
      } finally {
        this.busy.delete(repo);
      }
    }));
    this.changed();
  }
}
