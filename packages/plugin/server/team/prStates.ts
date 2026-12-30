// Whether a pull request is still open, for the member lists that show one (team_state, the sidebar's snapshot.json). A merged or closed PR is not
// what a member is working on, and the lists took every PR a member's tasks ever named. The state comes from `gh`, one `gh api graphql` call per
// repository for all its PRs, and is kept: merged is final and asked once; open is asked again after a couple of minutes, closed after a few (an unmerged PR can be reopened); a PR that
// could not be told (gh missing, not signed in, a PR of another host, an answer that did not parse) is not asked again for a minute. Reading is
// from the cache only (`known`), so no read runs `gh`; `refresh` is what asks, and it never throws and never waits past its limit.
import { runCommand, type Exec } from '../autostart/exec';
import { findProgram } from '../inbox/which';

export type PrState = 'open' | 'merged' | 'closed';

const OPEN_RECHECK_MS = 2 * 60_000;
const CLOSED_RECHECK_MS = 5 * 60_000;
/** An open answer older than this is not trusted any more: the PR may have merged since, and nothing could ask again. */
const OPEN_TRUST_MS = 10 * 60_000;
const UNKNOWN_RECHECK_MS = 60_000;
/** A repository gh says does not exist for this user (a made-up one in a review text, a private one without access): asked again only now and then, and told once. */
const GONE_RECHECK_MS = 6 * 60 * 60_000;
const GONE = /Could not resolve to a Repository/i;
const REFRESH_WAIT_MS = 5_000;
const EXEC_MS = 20_000;
const PER_CALL = 40;
const PR_PARTS = /^https:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/pull\/(\d+)$/;

export interface PrStatesDeps {
  exec?: Exec;
  /** The gh program. Default: found on the PATH and the usual folders. */
  gh?: string;
  now?: () => number;
  log?: (message: string) => void;
}

export class PrStates {
  private readonly cache = new Map<string, { state?: PrState; at: number; gone?: boolean }>();
  private readonly asking = new Set<string>();

  constructor(private readonly deps: PrStatesDeps = {}) {}

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  /** The state of a PR as last asked, or undefined: never asked, could not be told, or an open answer too old to trust. Runs nothing. */
  known(url: string): PrState | undefined {
    const entry = this.cache.get(url);
    if (!entry?.state) return undefined;
    if (entry.state === 'open' && this.now() - entry.at > OPEN_TRUST_MS) return undefined;
    return entry.state;
  }

  /** Whether a PR may be shown as someone's current one: only a PR known to be open. Unknown hides it. */
  isOpen(url: string): boolean {
    return this.known(url) === 'open';
  }

  private due(url: string): boolean {
    if (this.asking.has(url)) return false;
    const entry = this.cache.get(url);
    if (!entry) return true;
    if (entry.state === 'merged') return false;
    if (entry.gone) return this.now() - entry.at >= GONE_RECHECK_MS;
    return this.now() - entry.at >= (entry.state === 'open' ? OPEN_RECHECK_MS : entry.state === 'closed' ? CLOSED_RECHECK_MS : UNKNOWN_RECHECK_MS);
  }

  /** Asks for the PRs whose answer is missing or due, grouped by repository, and waits for the answer for at most `waitMs`. */
  async refresh(urls: Iterable<string>, waitMs: number = REFRESH_WAIT_MS): Promise<void> {
    const wanted = [...new Set(urls)].filter(url => this.due(url));
    if (wanted.length === 0) return;
    for (const url of wanted) this.asking.add(url);
    const work = this.ask(wanted).catch(error => this.deps.log?.(`could not ask for the state of ${wanted.length} PR(s): ${(error as Error).message}`)).finally(() => { for (const url of wanted) this.asking.delete(url); });
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([work, new Promise<void>(resolve => { timer = setTimeout(resolve, waitMs); timer.unref?.(); })]);
    clearTimeout(timer);
  }

  private async ask(urls: string[]): Promise<void> {
    const byRepo = new Map<string, Array<{ url: string; number: number }>>();
    for (const url of urls) {
      const parts = PR_PARTS.exec(url);
      if (!parts) {
        this.cache.set(url, { at: this.now() });
        continue;
      }
      const repo = `${parts[1]}/${parts[2]}`;
      byRepo.set(repo, [...(byRepo.get(repo) ?? []), { url, number: Number(parts[3]) }]);
    }
    for (const [repo, prs] of byRepo) {
      for (let at = 0; at < prs.length; at += PER_CALL) await this.askRepo(repo, prs.slice(at, at + PER_CALL));
    }
  }

  private async askRepo(repo: string, prs: Array<{ url: string; number: number }>): Promise<void> {
    const [owner, name] = repo.split('/');
    const fields = prs.map(pr => `p${pr.number}: pullRequest(number: ${pr.number}) { state }`).join(' ');
    const query = `query { repository(owner: "${owner}", name: "${name}") { ${fields} } }`;
    const states = new Map<number, PrState>();
    let gone = false;
    try {
      const program = this.deps.gh ?? findProgram('gh') ?? 'gh';
      const result = await (this.deps.exec ?? runCommand)(program, ['api', 'graphql', '-f', `query=${query}`], { timeoutMs: EXEC_MS });
      if (result.code !== 0 || result.timedOut) throw new Error((result.stderr || result.stdout).trim().slice(0, 160) || (result.timedOut ? 'timed out' : `exit ${result.code}`));
      const repository = (JSON.parse(result.stdout) as { data?: { repository?: Record<string, { state?: string } | null> | null } }).data?.repository;
      for (const pr of prs) {
        const state = repository?.[`p${pr.number}`]?.state;
        if (state === 'OPEN') states.set(pr.number, 'open');
        else if (state === 'MERGED') states.set(pr.number, 'merged');
        else if (state === 'CLOSED') states.set(pr.number, 'closed');
      }
    } catch (error) {
      gone = GONE.test((error as Error).message);
      const before = this.cache.get(prs[0]!.url);
      if (!(gone && before?.gone)) this.deps.log?.(`could not tell the state of ${prs.length} PR(s) of ${repo}: ${(error as Error).message}`);
    }
    const at = this.now();
    for (const pr of prs) {
      const state = states.get(pr.number);
      this.cache.set(pr.url, { ...(state ? { state } : {}), at, ...(gone ? { gone: true } : {}) });
    }
  }
}
