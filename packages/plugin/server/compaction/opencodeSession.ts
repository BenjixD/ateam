// What the idle compactor needs from opencode: how big a session's context is and what its latest compaction is doing (read from the
// session store, as the token totals are), and a way to ask for a compaction (opencode's HTTP API: `POST /api/session/:id/compact`).
//
// The call goes to the background server `opencode service` runs, which also holds the sessions Paseo drives (confirmed with a session
// created by `paseo run`: the compaction ran, was priced and recorded as a `compaction` message, and the agent stayed idle). The server's
// address is what `opencode service status` prints; its password is in `service.json` in opencode's config folder (basic auth, user
// `opencode`). The password is read for the call and never logged or kept.
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { execCommand } from '@getpaseo/plugin/server';
import { runCommand, type Exec } from '../autostart/exec';
import { findOpencode } from '../aoo/opencode';
import { modelName, opencodeDatabase } from '../metrics/tokens';

const SESSION_ID = /^ses_[A-Za-z0-9]+$/;

export interface SessionContext {
  /** The tokens of the prompt of the session's latest model call (input, cache read and cache write): what the next turn sends, and what a cold cache rewrites. */
  promptTokens?: number;
  /** The sequence number of that call's message, and of the latest compaction: a compaction after the call has already shrunk the context. */
  assistantSeq?: number;
  /** The sequence number of the session's latest user message: a turn somebody started on the session adds one (the compaction does not). */
  userSeq?: number;
  compaction?: { id: string; seq: number; status: 'running' | 'completed' | 'failed' | string; model?: string };
  /**
   * What the session's recent completed compactions left: the lowest prompt of the first model call after each of the last `RECENT_COMPACTIONS` (the session's floor: the fixed
   * prompt, the summary and the kept tail), and the prompt before and after the latest one. Absent for a session without a completed compaction that has had a call since.
   */
  floorTokens?: number;
  lastBefore?: number;
  lastAfter?: number;
}

/** How many of a session's latest completed compactions the floor is read from (older ones are of an older, smaller prompt). */
export const RECENT_COMPACTIONS = 3;

export type ContextSource = (sessionId: string) => Promise<SessionContext | undefined>;

const QUERY = (id: string) => {
  const last = (type: string) => `from session_message where session_id='${id}' and type='${type}' order by seq desc limit 1`;
  const prompt = "coalesce(json_extract(data,'$.tokens.input'),0)+coalesce(json_extract(data,'$.tokens.cache.read'),0)+coalesce(json_extract(data,'$.tokens.cache.write'),0)";
  // For each completed compaction: the prompt of the model call just before it, and of the first one after it (calls that report no prompt are not calls).
  const calls = `calls as (select seq, ${prompt} as p from session_message where session_id='${id}' and type='assistant'), `
    + `done as (select seq from session_message where session_id='${id}' and type='compaction' and json_extract(data,'$.status')='completed' order by seq desc limit ${RECENT_COMPACTIONS}), `
    + `pairs as (select done.seq as seq, (select p from calls where calls.seq<done.seq and p>0 order by calls.seq desc limit 1) as before, (select p from calls where calls.seq>done.seq and p>0 order by calls.seq limit 1) as after from done)`;
  return `with ${calls} select (select seq ${last('assistant')}) as assistantSeq, `
    + `(select ${prompt} ${last('assistant')}) as promptTokens, `
    + `(select seq ${last('user')}) as userSeq, `
    + `(select id ${last('compaction')}) as compactionId, (select seq ${last('compaction')}) as compactionSeq, `
    + `(select json_extract(data,'$.status') ${last('compaction')}) as compactionStatus, (select json_extract(data,'$.model') ${last('compaction')}) as compactionModel, `
    + `(select min(after) from pairs) as floorTokens, (select before from pairs where after is not null order by seq desc limit 1) as lastBefore, (select after from pairs where after is not null order by seq desc limit 1) as lastAfter`;
};

/** Reads the context of a session with the `sqlite3` command, read-only (the file is opencode's). Undefined when it cannot be read. */
export function opencodeContext(options: { database?: () => string; run?: (database: string, query: string) => Promise<string> } = {}): ContextSource {
  const run = options.run ?? (async (database, query) => (await execCommand('sqlite3', ['-readonly', '-json', database, query], { timeout: 5_000 })).stdout);
  return async sessionId => {
    if (!SESSION_ID.test(sessionId)) return undefined;
    try {
      const [row] = JSON.parse(await run((options.database ?? (() => opencodeDatabase()))(), QUERY(sessionId))) as Array<Record<string, unknown>>;
      if (!row) return undefined;
      const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
      const context: SessionContext = {};
      if (num(row.promptTokens) !== undefined) context.promptTokens = num(row.promptTokens);
      if (num(row.assistantSeq) !== undefined) context.assistantSeq = num(row.assistantSeq);
      if (num(row.userSeq) !== undefined) context.userSeq = num(row.userSeq);
      if (num(row.floorTokens) !== undefined) context.floorTokens = num(row.floorTokens);
      if (num(row.lastBefore) !== undefined) context.lastBefore = num(row.lastBefore);
      if (num(row.lastAfter) !== undefined) context.lastAfter = num(row.lastAfter);
      if (typeof row.compactionId === 'string' && num(row.compactionSeq) !== undefined) {
        const model = modelName(row.compactionModel);
        context.compaction = { id: row.compactionId, seq: num(row.compactionSeq)!, status: typeof row.compactionStatus === 'string' ? row.compactionStatus : 'running', ...(model ? { model } : {}) };
      }
      return context;
    } catch {
      return undefined;
    }
  };
}

/** The `guard` of a request said the team is no longer idle: nothing was sent. */
export class NotIdleError extends Error {
  constructor(reason = 'the team is not idle') { super(reason); this.name = 'NotIdleError'; }
}

/**
 * Asks opencode to compact a session; resolves with the id of the compaction message. Throws with a reason that holds no secret.
 * `guard` is asked once more, as late as possible (after the server's address is found; the request goes out right after it answers) (after the server's address is found): false sends nothing
 * and throws `NotIdleError`.
 */
export type Compact = (sessionId: string, guard?: () => boolean | Promise<boolean>) => Promise<{ id: string }>;

interface CompactDeps {
  env?: NodeJS.ProcessEnv;
  exec?: Exec;
  home?: string;
  /** The `opencode` program; default: found as `aoo attach` finds it. */
  opencodePath?: string;
  fetch?: typeof fetch;
  /** The contents of opencode's `service.json`; default: read from the config folder. */
  serviceFile?: () => string;
  timeoutMs?: number;
}

const URL_IN = /https?:\/\/[^\s"']+/;

/** Where opencode's server is and how to call it: its address from `opencode service status`, its password (if any) from `service.json`. Nothing is logged or kept. */
function serviceOf(deps: CompactDeps): () => Promise<{ url: string; headers: Record<string, string> }> {
  const env = deps.env ?? process.env;
  const exec = deps.exec ?? runCommand;
  const serviceFile = deps.serviceFile ?? (() => readFileSync(join(env.XDG_CONFIG_HOME || join(deps.home ?? homedir(), '.config'), 'opencode', 'service.json'), 'utf8'));
  return async () => {
    const found = deps.opencodePath ? { path: deps.opencodePath } : await findOpencode(env, { exec, ...(deps.home ? { home: deps.home } : {}) });
    if (!('path' in found)) throw new Error('opencode was not found');
    const status = await exec(found.path, ['service', 'status'], { timeoutMs: 10_000, env });
    const url = status.code === 0 ? URL_IN.exec(status.stdout)?.[0]?.replace(/\/+$/, '') : undefined;
    if (!url) throw new Error('the opencode server is not running (opencode service status)');
    let password: string | undefined;
    try { password = (JSON.parse(serviceFile()) as { password?: unknown }).password as string | undefined; } catch { /* no password: the server may not need one */ }
    const headers: Record<string, string> = { 'content-type': 'application/json', ...(typeof password === 'string' && password ? { authorization: `Basic ${Buffer.from(`opencode:${password}`).toString('base64')}` } : {}) };
    return { url, headers };
  };
}

export function opencodeCompact(deps: CompactDeps = {}): Compact {
  const doFetch = deps.fetch ?? fetch;
  const timeoutMs = deps.timeoutMs ?? 30_000;
  const service = serviceOf(deps);
  return async (sessionId, guard) => {
    if (!SESSION_ID.test(sessionId)) throw new Error('not an opencode session id');
    const { url, headers } = await service();
    if (guard && !(await guard())) throw new NotIdleError();
    const response = await doFetch(`${url}/api/session/${sessionId}/compact`, { method: 'POST', headers, body: JSON.stringify({ delivery: 'queue' }), signal: AbortSignal.timeout(timeoutMs) });
    if (!response.ok) throw new Error(`opencode answered ${response.status} to the compact request`);
    const body = (await response.json()) as { data?: { id?: unknown } };
    if (typeof body.data?.id !== 'string') throw new Error('opencode gave no compaction id');
    return { id: body.data.id };
  };
}

/** Puts a text in a session's instructions under a key (replacing the one there); resolves when opencode has it. Throws with a reason that holds no secret. */
export type PutInstruction = (sessionId: string, key: string, value: string) => Promise<void>;

const ENTRY_KEY = /^[a-z][a-z0-9-]{0,40}$/;

/**
 * opencode keeps "instruction entries" of a session: keyed texts rendered in its system instructions, which a compaction does not touch (checked on
 * a real session: the entry is in the context after the compaction). The resume note goes there, so the session that wakes after a compaction has it
 * whatever the summary kept. `PUT /api/experimental/session/:id/instructions/entries/:key`.
 */
export function opencodeInstruction(deps: CompactDeps = {}): PutInstruction {
  const doFetch = deps.fetch ?? fetch;
  const timeoutMs = deps.timeoutMs ?? 30_000;
  const service = serviceOf(deps);
  return async (sessionId, key, value) => {
    if (!SESSION_ID.test(sessionId)) throw new Error('not an opencode session id');
    if (!ENTRY_KEY.test(key)) throw new Error('not an instruction key');
    const { url, headers } = await service();
    const response = await doFetch(`${url}/api/experimental/session/${sessionId}/instructions/entries/${key}`, { method: 'PUT', headers, body: JSON.stringify({ value }), signal: AbortSignal.timeout(timeoutMs) });
    if (!response.ok) throw new Error(`opencode answered ${response.status} to the instruction entry`);
  };
}

/** Removes the entry again; resolves when it is gone (or the session or the entry is already gone). Throws with a reason that holds no secret. */
export type RemoveInstruction = (sessionId: string, key: string) => Promise<void>;

/** `DELETE /api/experimental/session/:id/instructions/entries/:key`: only the keyed entry the plugin wrote; the session and the user's configuration are not touched. */
export function opencodeRemoveInstruction(deps: CompactDeps = {}): RemoveInstruction {
  const doFetch = deps.fetch ?? fetch;
  const timeoutMs = deps.timeoutMs ?? 30_000;
  const service = serviceOf(deps);
  return async (sessionId, key) => {
    if (!SESSION_ID.test(sessionId)) throw new Error('not an opencode session id');
    if (!ENTRY_KEY.test(key)) throw new Error('not an instruction key');
    const { url, headers } = await service();
    const response = await doFetch(`${url}/api/experimental/session/${sessionId}/instructions/entries/${key}`, { method: 'DELETE', headers, signal: AbortSignal.timeout(timeoutMs) });
    if (!response.ok && response.status !== 404) throw new Error(`opencode answered ${response.status} to the removal of the instruction entry`);
  };
}

const MESSAGE_ID = /^msg_[A-Za-z0-9]+$/;

/**
 * Takes a compaction back because the team is no longer idle: while it is still queued it is cancelled (it never runs); once opencode has started it, the
 * session's execution is interrupted (without `resume`, so nothing else queued on the session starts), but only when the session's latest compaction is
 * the running one, so that no turn of the member's own is ever the one stopped. Resolves with what was done; throws with a reason that holds no secret.
 */
export type Abort = (sessionId: string, compactionId: string, running: () => Promise<boolean>) => Promise<'cancelled' | 'interrupted' | 'gone'>;

export function opencodeAbort(deps: CompactDeps = {}): Abort {
  const service = serviceOf(deps);
  const doFetch = deps.fetch ?? fetch;
  const timeoutMs = deps.timeoutMs ?? 30_000;
  return async (sessionId, compactionId, running) => {
    if (!SESSION_ID.test(sessionId) || !MESSAGE_ID.test(compactionId)) throw new Error('not an opencode session or compaction id');
    const { url, headers } = await service();
    const call = (method: string, path: string) => doFetch(`${url}/api/session/${sessionId}${path}`, { method, headers, signal: AbortSignal.timeout(timeoutMs) });
    const inbox = await call('GET', '/inbox');
    if (inbox.ok) {
      const listed = JSON.stringify(await inbox.json().catch(() => null)).includes(`"${compactionId}"`);
      if (listed) {
        const cancelled = await call('DELETE', `/inbox/${compactionId}`);
        if (!cancelled.ok) throw new Error(`opencode answered ${cancelled.status} to the cancel request`);
        return 'cancelled';
      }
    } else if (inbox.status !== 404) throw new Error(`opencode answered ${inbox.status} to the inbox request`);
    if (!(await running())) return 'gone';
    const stopped = await call('POST', '/interrupt');
    if (!stopped.ok) throw new Error(`opencode answered ${stopped.status} to the interrupt request`);
    return 'interrupted';
  };
}
