// Where an agent's tokens come from. Paseo's own `lastUsage` is empty for opencode agents, so for those the totals are read from
// opencode's session store (a SQLite file, `session_v2`: the running totals of a session and of the sessions it started). The
// totals only grow, so the caller keeps the last reading per agent and records the difference. Other providers have no source here:
// their turns are counted as a gap, never as zero.
import { homedir } from 'node:os';
import { join } from 'node:path';
import { execCommand } from '@getpaseo/plugin/server';

export interface Tokens {
  input: number;
  output: number;
  reasoning: number;
  cacheRead: number;
  cacheWrite: number;
  /** Dollars, as opencode priced the calls. */
  cost: number;
}

export const noTokens = (): Tokens => ({ input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, cost: 0 });

export function addTokens(a: Tokens | undefined, b: Tokens): Tokens {
  const sum = a ?? noTokens();
  return { input: sum.input + b.input, output: sum.output + b.output, reasoning: sum.reasoning + b.reasoning, cacheRead: sum.cacheRead + b.cacheRead, cacheWrite: sum.cacheWrite + b.cacheWrite, cost: sum.cost + b.cost };
}

/** `now` minus `before`, never below zero. */
export function tokensSince(now: Tokens, before: Tokens): Tokens {
  const d = (a: number, b: number) => Math.max(0, a - b);
  return { input: d(now.input, before.input), output: d(now.output, before.output), reasoning: d(now.reasoning, before.reasoning), cacheRead: d(now.cacheRead, before.cacheRead), cacheWrite: d(now.cacheWrite, before.cacheWrite), cost: d(now.cost, before.cost) };
}

/** The running totals of a provider session, or undefined when they cannot be read (no source for the provider, no store, no such session). */
export type TokenSource = (provider: string, sessionId: string) => Promise<Tokens | undefined>;

const SESSION_ID = /^ses_[A-Za-z0-9]+$/;

export function opencodeDatabase(env: NodeJS.ProcessEnv = process.env): string {
  return env.AGENT_TEAMS_OPENCODE_DB || join(env.XDG_DATA_HOME || join(homedir(), '.local', 'share'), 'opencode', 'opencode.db');
}

const QUERY = (id: string) => `with recursive s(id) as (select id from session_v2 where id='${id}' union all select c.id from session_v2 c join s on c.parent_id=s.id) `
  + 'select count(*) as n, coalesce(sum(tokens_input),0) as input, coalesce(sum(tokens_output),0) as output, coalesce(sum(tokens_reasoning),0) as reasoning, '
  + 'coalesce(sum(tokens_cache_read),0) as cacheRead, coalesce(sum(tokens_cache_write),0) as cacheWrite, coalesce(sum(cost),0) as cost from session_v2 where id in (select id from s)';

/** Reads the totals with the `sqlite3` command (read-only: the file is opencode's), counting the session and the ones it started. */
export function opencodeTokens(options: { database?: () => string; run?: (database: string, query: string) => Promise<string> } = {}): TokenSource {
  const run = options.run ?? (async (database, query) => (await execCommand('sqlite3', ['-readonly', '-json', database, query], { timeout: 10_000 })).stdout);
  return async (provider, sessionId) => {
    if (!provider.split('/')[0].startsWith('opencode') || !SESSION_ID.test(sessionId)) return undefined;
    try {
      const [row] = JSON.parse(await run((options.database ?? (() => opencodeDatabase()))(), QUERY(sessionId))) as Array<Record<string, number>>;
      if (!row || !(row.n > 0)) return undefined;
      return { input: row.input, output: row.output, reasoning: row.reasoning, cacheRead: row.cacheRead, cacheWrite: row.cacheWrite, cost: row.cost };
    } catch {
      return undefined;
    }
  };
}
