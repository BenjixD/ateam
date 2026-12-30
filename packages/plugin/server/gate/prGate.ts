// The PR gate of an always-on PR-review team: a cheap, model-free check that runs every few minutes, compares the pull
// requests the user reviews with what it saw last time, and tells the inbox (one entry and one notification) only when something
// changed. A run that finds nothing new writes nothing: no entry, no log line, no model turn. A new PR, new commits, a failed check or a review
// also wake the orchestrator (a note it is prompted with), so no model poll is needed to find them (G7). It only reads GitHub (`gh api user`,
// `gh search prs`, `gh pr view`, `gh api .../comments`): it posts, comments, reacts and deletes nothing.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { type Exec, runCommand } from '../autostart/exec';
import type { Teller } from '../inbox/tell';
import { findProgram } from '../inbox/which';
import { writeFileAtomic } from '../shared';
import { isPaused, listAlwaysOnTeams } from '../team/alwaysOn';
import type { TeamStore } from '../team/store';

const STATE_FILE = 'pr-gate.json';
const CONFIG_FILE = 'gate.json';
const EXEC_MS = 60_000;
/** Consecutive failed runs (5 minutes apart) after which the inbox is told the watch is blind. */
const BLIND_AFTER = 6;

interface GateConfig {
  /** `owner/name` of the repositories to watch; empty: any. */
  repos: string[];
  /** A pull request is looked at only when its title matches this (a JavaScript regular expression); empty: any. */
  titlePattern: string;
  /** Authors whose comments and reviews do not count (bots). */
  ignoreAuthors: string[];
}

const DEFAULT_CONFIG: GateConfig = { repos: [], titlePattern: '', ignoreAuthors: ['claude', 'aviator-app', 'github-actions', 'socket-security', 'copilot-pull-request-reviewer'] };

export interface PrSnapshot {
  repo: string;
  number: number;
  url: string;
  title: string;
  author: string;
  state: 'open' | 'merged' | 'closed';
  head: string;
  /** Names of the checks whose latest run failed. */
  failing: string[];
  /** Latest review of each reviewer other than the user: `login: STATE`. */
  reviews: Record<string, string>;
  /** Comments by others (not bots) on the conversation and on the diff. */
  comments: number;
  inline: number;
  lastCommenter?: string;
}

interface GateState {
  login?: string;
  /** False until the first run has recorded what already exists: that run tells nothing. */
  initialized: boolean;
  prs: Record<string, PrSnapshot>;
  /** Consecutive runs that could not read GitHub. */
  failures: number;
  /** The "watch is blind" entry has been written for this streak of failures. */
  toldBlind?: boolean;
  checkedAt?: string;
}

interface GateEvent { pr: PrSnapshot; kind: 'new' | 'commits' | 'checks' | 'review' | 'comments' | 'merged' | 'closed'; text: string }

interface GateResult {
  action: 'ok' | 'baseline' | 'told' | 'error';
  tracked: number;
  told: number;
  error?: string;
}

/** The events that need the orchestrator's review work: it is woken for them (G7). Comments, merges and closes are only told to the inbox. */
const WAKING: ReadonlySet<GateEvent['kind']> = new Set(['new', 'commits', 'checks', 'review']);

interface GateDeps {
  teller: Pick<Teller, 'tell'>;
  /** Wakes the orchestrator of the team with a note (no model is used to find the event; only this wake starts one). Absent: the orchestrator is not woken. */
  wake?: (text: string) => Promise<void>;
  team: { id: string; name: string };
  folder: string;
  exec?: Exec;
  gh?: string;
  now?: () => number;
  log?: (message: string) => void;
}

const short = (sha: string) => sha.slice(0, 7);
const label = (pr: PrSnapshot) => `${pr.repo.split('/').pop()}#${pr.number}`;

/** The repositories (`owner/name`) a team's PR gate watches, from its `gate.json`; none when it has no gate or names no repository. */
export function gateRepos(folder: string): string[] {
  return readConfig(folder).repos;
}

function readConfig(folder: string): GateConfig {
  try {
    const raw = JSON.parse(readFileSync(join(folder, CONFIG_FILE), 'utf8')) as Partial<GateConfig>;
    return {
      repos: Array.isArray(raw.repos) ? raw.repos.filter((r): r is string => typeof r === 'string') : DEFAULT_CONFIG.repos,
      titlePattern: typeof raw.titlePattern === 'string' ? raw.titlePattern : DEFAULT_CONFIG.titlePattern,
      ignoreAuthors: Array.isArray(raw.ignoreAuthors) ? raw.ignoreAuthors.filter((r): r is string => typeof r === 'string') : DEFAULT_CONFIG.ignoreAuthors,
    };
  } catch {
    return DEFAULT_CONFIG;
  }
}

function readState(folder: string): GateState {
  try {
    const raw = JSON.parse(readFileSync(join(folder, STATE_FILE), 'utf8')) as Partial<GateState>;
    return { initialized: raw.initialized === true, prs: raw.prs && typeof raw.prs === 'object' ? raw.prs : {}, failures: typeof raw.failures === 'number' ? raw.failures : 0, ...(raw.login ? { login: raw.login } : {}), ...(raw.toldBlind ? { toldBlind: true } : {}), ...(raw.checkedAt ? { checkedAt: raw.checkedAt } : {}) };
  } catch {
    return { initialized: false, prs: {}, failures: 0 };
  }
}

const writeState = (folder: string, state: GateState) => writeFileAtomic(join(folder, STATE_FILE), JSON.stringify(state, null, 2) + '\n');

/** What changed between two sightings of one pull request, in the order a reader wants it. `before` undefined: first sighting after the baseline. */
export function diff(before: PrSnapshot | undefined, after: PrSnapshot): GateEvent[] {
  const at = (kind: GateEvent['kind'], text: string): GateEvent => ({ pr: after, kind, text });
  if (!before) return [at('new', 'new on your review list.')];
  const events: GateEvent[] = [];
  if (after.state === 'merged') events.push(at('merged', 'merged.'));
  else if (after.state === 'closed') events.push(at('closed', 'closed without merging.'));
  if (events.length) return events;
  if (before.head !== after.head) events.push(at('commits', `new commits pushed (${short(before.head)} to ${short(after.head)}).`));
  const newlyFailing = after.failing.filter(name => !before.failing.includes(name));
  if (newlyFailing.length) events.push(at('checks', `${newlyFailing.length === 1 ? 'a check failed' : `${newlyFailing.length} checks failed`}: ${newlyFailing.slice(0, 3).join(', ')}${newlyFailing.length > 3 ? ', ...' : ''}.`));
  for (const [who, state] of Object.entries(after.reviews)) {
    if (before.reviews[who] === state) continue;
    const verb = state === 'APPROVED' ? 'approved' : state === 'CHANGES_REQUESTED' ? 'requested changes' : state === 'DISMISSED' ? 'had a review dismissed' : 'reviewed';
    events.push(at('review', `${who} ${verb}.`));
  }
  const fresh = Math.max(0, after.comments - before.comments) + Math.max(0, after.inline - before.inline);
  if (fresh > 0) events.push(at('comments', `${fresh} new comment${fresh === 1 ? '' : 's'}${after.lastCommenter ? ` (latest by ${after.lastCommenter})` : ''}.`));
  return events;
}

class PrGate {
  constructor(private readonly deps: GateDeps) {}

  private async gh(args: string[]): Promise<string> {
    const program = this.deps.gh ?? findProgram('gh') ?? 'gh';
    const result = await (this.deps.exec ?? runCommand)(program, args, { timeoutMs: EXEC_MS });
    if (result.code !== 0 || result.timedOut) throw new Error(`gh ${args.slice(0, 2).join(' ')} failed: ${(result.stderr || result.stdout).trim().slice(0, 200) || (result.timedOut ? 'timed out' : `exit ${result.code}`)}`);
    return result.stdout;
  }

  private async json<T>(args: string[]): Promise<T> {
    return JSON.parse(await this.gh(args)) as T;
  }

  /** The pull requests the user reviews (asked to, or already did), inside the configured scope, never the user's own and never drafts. */
  private async discover(login: string, config: GateConfig): Promise<string[]> {
    type Row = { url: string; title: string; isDraft?: boolean; author?: { login?: string }; repository?: { nameWithOwner?: string } };
    const fields = 'url,title,isDraft,author,repository';
    const rows: Row[] = [];
    for (const flag of ['--review-requested', '--reviewed-by']) {
      rows.push(...await this.json<Row[]>(['search', 'prs', '--state', 'open', flag, '@me', '--json', fields, '--limit', '100']));
    }
    const pattern = config.titlePattern ? new RegExp(config.titlePattern) : undefined;
    const urls = new Set<string>();
    for (const row of rows) {
      if (row.isDraft || row.author?.login === login) continue;
      if (config.repos.length && !config.repos.includes(row.repository?.nameWithOwner ?? '')) continue;
      if (pattern && !pattern.test(row.title)) continue;
      urls.add(row.url);
    }
    return [...urls];
  }

  private async snapshot(url: string, login: string, config: GateConfig): Promise<PrSnapshot> {
    type Check = { name?: string; context?: string; status?: string; conclusion?: string; state?: string; startedAt?: string; completedAt?: string };
    type View = {
      number: number; title: string; url: string; state: string; headRefOid: string; author?: { login?: string };
      latestReviews?: { author?: { login?: string }; state?: string }[];
      comments?: { author?: { login?: string } }[];
      statusCheckRollup?: Check[];
    };
    const view = await this.json<View>(['pr', 'view', url, '--json', 'number,title,url,state,headRefOid,author,latestReviews,comments,statusCheckRollup']);
    const [, owner, name] = /github\.com\/([^/]+)\/([^/]+)\/pull\//.exec(view.url) ?? [];
    const repo = `${owner}/${name}`;
    const ignored = (who?: string) => !who || who === login || who.endsWith('[bot]') || config.ignoreAuthors.includes(who);

    const latest = new Map<string, Check>();
    for (const check of view.statusCheckRollup ?? []) {
      const key = check.name ?? check.context ?? '';
      const seen = latest.get(key);
      if (!seen || (check.startedAt ?? check.completedAt ?? '') >= (seen.startedAt ?? seen.completedAt ?? '')) latest.set(key, check);
    }
    const failing = [...latest.entries()]
      .filter(([, c]) => ['FAILURE', 'TIMED_OUT', 'STARTUP_FAILURE', 'ACTION_REQUIRED'].includes(c.conclusion ?? '') || ['FAILURE', 'ERROR'].includes(c.state ?? ''))
      .map(([key]) => key)
      .sort();

    const reviews: Record<string, string> = {};
    for (const review of view.latestReviews ?? []) {
      const who = review.author?.login;
      if (!ignored(who) && review.state) reviews[who!] = review.state;
    }
    const talk = (view.comments ?? []).map(c => c.author?.login).filter(who => !ignored(who)) as string[];
    const inlineAuthors = view.state === 'OPEN'
      ? (JSON.parse(await this.gh(['api', `repos/${repo}/pulls/${view.number}/comments?per_page=100`, '--jq', '[.[].user.login]'])) as string[]).filter(who => !ignored(who))
      : [];
    return {
      repo, number: view.number, url: view.url, title: view.title, author: view.author?.login ?? 'unknown',
      state: view.state === 'MERGED' ? 'merged' : view.state === 'CLOSED' ? 'closed' : 'open',
      head: view.headRefOid, failing, reviews, comments: talk.length, inline: inlineAuthors.length,
      ...(talk.length || inlineAuthors.length ? { lastCommenter: (inlineAuthors.at(-1) ?? talk.at(-1)) as string } : {}),
    };
  }

  /** One pass. Never throws: a failure is the result `error`, counted, and told once the watch has been blind for half an hour. */
  async run(): Promise<GateResult> {
    const { folder, team } = this.deps;
    const state = readState(folder);
    const now = new Date((this.deps.now ?? Date.now)()).toISOString();
    try {
      const config = readConfig(folder);
      const login = state.login ?? (await this.gh(['api', 'user', '--jq', '.login'])).trim();
      if (!login) throw new Error('gh api user answered no login');
      const urls = new Set([...await this.discover(login, config), ...Object.keys(state.prs)]);
      const next: Record<string, PrSnapshot> = {};
      const events: GateEvent[] = [];
      for (const url of urls) {
        const before = state.prs[url];
        const after = await this.snapshot(url, login, config);
        if (after.state === 'open') next[url] = after;
        if (state.initialized) events.push(...diff(before, after));
      }

      let told = 0;
      const byPr = new Map<string, GateEvent[]>();
      for (const event of events) byPr.set(event.pr.url, [...byPr.get(event.pr.url) ?? [], event]);
      for (const [url, list] of byPr) {
        const pr = list[0]!.pr;
        const first = list[0]!;
        const lead = first.kind === 'new' ? 'new PR to review' : first.text.replace(/\.$/, '');
        const result = await this.deps.teller.tell({
          team: team.id, name: team.name, kind: 'pr',
          title: `${label(pr)}: ${lead}${list.length > 1 ? ` (+${list.length - 1} more)` : ''}`,
          text: `${pr.title} (by ${pr.author}). ${list.map(e => e.text[0]!.toUpperCase() + e.text.slice(1)).join(' ')}`,
          url,
        });
        if (result.written || result.skipped === 'duplicate') told++;
        else this.deps.log?.(`pr gate: nothing written for ${url}`);
        if (result.written && this.deps.wake && list.some(e => WAKING.has(e.kind))) {
          const waking = list.filter(e => WAKING.has(e.kind));
          const note = `[team] PR gate: ${label(pr)} (${pr.url}): ${waking.map(e => e.text.replace(/\.$/, '')).join('; ')}. Review it as the rules say if you have not reviewed this head yet; the gate found it without a model.`;
          await this.deps.wake(note).catch(error => this.deps.log?.(`pr gate: could not wake the orchestrator for ${url}: ${(error as Error).message}`));
        }
      }

      writeState(folder, { login, initialized: true, prs: next, failures: 0, checkedAt: now });
      if (!state.initialized) return { action: 'baseline', tracked: Object.keys(next).length, told: 0 };
      return { action: told ? 'told' : 'ok', tracked: Object.keys(next).length, told };
    } catch (error) {
      const message = (error as Error).message;
      const failures = state.failures + 1;
      let toldBlind = state.toldBlind;
      if (failures >= BLIND_AFTER && !state.toldBlind) {
        await this.deps.teller.tell({ team: team.id, name: team.name, kind: 'watch', title: 'PR watch cannot read GitHub', text: `${failures} checks in a row failed (${message}). Nothing is being watched until \`gh\` works again: run \`gh auth status\`.` });
        toldBlind = true;
      }
      writeState(folder, { ...state, failures, ...(toldBlind ? { toldBlind } : {}) });
      return { action: 'error', tracked: Object.keys(state.prs).length, told: 0, error: message };
    }
  }
}

/** One pass of the gate over every always-on team that opted in by having a `gate.json` in its folder; a team the user paused is skipped (one the daily budget paused is not: the gate costs nothing and is what tells the user). */
export async function runGates(deps: { store: TeamStore; teller: Pick<Teller, 'tell'>; wake?: (teamId: string, text: string) => Promise<void>; exec?: Exec; gh?: string; now?: () => number; log?: (message: string) => void }): Promise<Record<string, GateResult>> {
  const results: Record<string, GateResult> = {};
  for (const team of listAlwaysOnTeams(deps.store)) {
    const folder = deps.store.folder(team.id);
    if ((isPaused(team) && team.alwaysOn?.pausedBy !== 'budget') || !existsSync(join(folder, CONFIG_FILE))) continue;
    try {
      // A team the budget paused is told but not woken: a wake is a model turn, and the guard stopped those.
      const wake = deps.wake && !isPaused(team) ? (text: string) => deps.wake!(team.id, text) : undefined;
      results[team.id] = await new PrGate({ ...deps, wake, team: { id: team.id, name: team.name }, folder }).run();
    } catch (error) {
      deps.log?.(`pr gate: ${team.name}: ${(error as Error).message}`);
      results[team.id] = { action: 'error', tracked: 0, told: 0, error: (error as Error).message };
    }
  }
  return results;
}
