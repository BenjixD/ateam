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
export type TokenSource = (provider: string, sessionId: string) => Promise<SessionTotals | undefined>;

/** The totals, and the model the session runs (`openrouter/openai/gpt-5.6-sol`: provider and model id, as a charter names it) when the source knows. */
export type SessionTotals = Tokens & { model?: string };

/** `{"id":"openai/gpt-5.6-sol","providerID":"openrouter","variant":"high"}` as the `provider/model` a rate is keyed by. */
export function modelName(raw: unknown): string | undefined {
  try {
    const value = typeof raw === 'string' ? JSON.parse(raw) : raw;
    const { id, providerID } = (value ?? {}) as { id?: unknown; providerID?: unknown };
    return typeof id === 'string' && id ? (typeof providerID === 'string' && providerID ? `${providerID}/${id}` : id) : undefined;
  } catch {
    return undefined;
  }
}

const SESSION_ID = /^ses_[A-Za-z0-9]+$/;

export function opencodeDatabase(env: NodeJS.ProcessEnv = process.env): string {
  return env.AGENT_TEAMS_OPENCODE_DB || join(env.XDG_DATA_HOME || join(homedir(), '.local', 'share'), 'opencode', 'opencode.db');
}

const QUERY = (id: string) => `with recursive s(id) as (select id from session_v2 where id='${id}' union all select c.id from session_v2 c join s on c.parent_id=s.id) `
  + 'select count(*) as n, coalesce(sum(tokens_input),0) as input, coalesce(sum(tokens_output),0) as output, coalesce(sum(tokens_reasoning),0) as reasoning, '
  + 'coalesce(sum(tokens_cache_read),0) as cacheRead, coalesce(sum(tokens_cache_write),0) as cacheWrite, coalesce(sum(cost),0) as cost, '
  + `(select model from session_v2 where id='${id}') as model from session_v2 where id in (select id from s)`;

/** Reads the totals with the `sqlite3` command (read-only: the file is opencode's), counting the session and the ones it started. */
export function opencodeTokens(options: { database?: () => string; run?: (database: string, query: string) => Promise<string> } = {}): TokenSource {
  const run = options.run ?? (async (database, query) => (await execCommand('sqlite3', ['-readonly', '-json', database, query], { timeout: 5_000 })).stdout);
  return async (provider, sessionId) => {
    if (!provider.split('/')[0].startsWith('opencode') || !SESSION_ID.test(sessionId)) return undefined;
    try {
      const [row] = JSON.parse(await run((options.database ?? (() => opencodeDatabase()))(), QUERY(sessionId))) as Array<Record<string, number>>;
      if (!row || !(row.n > 0)) return undefined;
      const model = modelName((row as { model?: unknown }).model);
      return { input: row.input, output: row.output, reasoning: row.reasoning, cacheRead: row.cacheRead, cacheWrite: row.cacheWrite, cost: row.cost, ...(model ? { model } : {}) };
    } catch {
      return undefined;
    }
  };
}

/** What each of the compaction messages `ids` of a session used so far (its own tokens and cost), by id; undefined when it cannot be read. An id with no message is zero. */
/** The tokens of a compaction message, and the model it ran on as its own row says (known only once the compaction has started, so it may be read long after the request). */
export type CompactionTokens = Tokens & { model?: string };
export type CompactionUsage = (sessionId: string, ids: string[]) => Promise<Record<string, CompactionTokens> | undefined>;

const MESSAGE_ID = /^msg_[A-Za-z0-9]+$/;

/** The sum of what each of them used. */
export const sumTokens = (by: Record<string, Tokens>): Tokens => Object.values(by).reduce((sum, t) => addTokens(sum, t), noTokens());

/**
 * A compaction is a message of its own in the session, and the session's totals include what it used. This reads it by id, so the plugin can
 * give it to the compaction and keep it out of the turn that happens to be measured around it.
 */
export function opencodeCompactionUsage(options: { database?: () => string; run?: (database: string, query: string) => Promise<string> } = {}): CompactionUsage {
  const run = options.run ?? (async (database, query) => (await execCommand('sqlite3', ['-readonly', '-json', database, query], { timeout: 5_000 })).stdout);
  return async (sessionId, ids) => {
    if (!SESSION_ID.test(sessionId) || ids.some(id => !MESSAGE_ID.test(id))) return undefined;
    if (ids.length === 0) return {};
    const num = (path: string) => `coalesce(json_extract(data,'${path}'),0)`;
    const query = `select id, ${num('$.tokens.input')} as input, ${num('$.tokens.output')} as output, ${num('$.tokens.reasoning')} as reasoning, `
      + `${num('$.tokens.cache.read')} as cacheRead, ${num('$.tokens.cache.write')} as cacheWrite, ${num('$.cost')} as cost, json_extract(data,'$.model') as model `
      + `from session_message where session_id='${sessionId}' and type='compaction' and id in (${ids.map(id => `'${id}'`).join(',')})`;
    try {
      const rows = JSON.parse(await run((options.database ?? (() => opencodeDatabase()))(), query) || '[]') as Array<Record<string, number | string>>;
      const by: Record<string, CompactionTokens> = Object.fromEntries(ids.map(id => [id, noTokens()]));
      for (const row of rows) by[String(row.id)] = { input: Number(row.input), output: Number(row.output), reasoning: Number(row.reasoning), cacheRead: Number(row.cacheRead), cacheWrite: Number(row.cacheWrite), cost: Number(row.cost), ...(modelName(row.model) ? { model: modelName(row.model) } : {}) };
      return by;
    } catch {
      return undefined;
    }
  };
}
