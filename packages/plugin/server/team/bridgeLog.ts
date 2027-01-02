// What Paseo's daemon log says about the tool bridge. The bridge binds an OpenCode session to its Paseo tools; after the OpenCode event
// stream stalls, Paseo's reconnect POSTs `/api/rpc/paseo.bridge/bind`, OpenCode answers HTTP 400 and the daemon logs "OpenCode reconnect
// reconciliation failed ... Cannot connect the Paseo tool bridge". The session then has no `paseo_*` tools until it is reopened, and nothing
// else says so: the plugin's record of the tools it handed out (`orchestrator-tools.json`) is written at open and stays true-looking.
// These two functions read that one signal; `bridgeVerdict` sets it against the record.
import { closeSync, fstatSync, openSync, readSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { ToolsRecord } from '../autostart/watchdog';
import { isBridgeError } from './providerFault';

/** How much of the end of the log is read: a stall and its failure are minutes apart, and the log is many megabytes. */
const TAIL_BYTES = 1_000_000;

/** Paseo's daemon log (`$PASEO_HOME/daemon.log`, else `~/.paseo/daemon.log`). */
export function daemonLogFile(env: NodeJS.ProcessEnv = process.env, home: string = homedir()): string {
  return join(env.PASEO_HOME?.trim() || join(home, '.paseo'), 'daemon.log');
}

/** The last `bytes` of a file as text, or '' when it cannot be read. */
function tailOf(file: string, bytes: number): string {
  let fd: number | undefined;
  try {
    fd = openSync(file, 'r');
    const size = fstatSync(fd).size;
    const length = Math.min(size, bytes);
    const buffer = Buffer.alloc(length);
    readSync(fd, buffer, 0, length, size - length);
    return buffer.toString('utf8');
  } catch {
    return '';
  } finally {
    if (fd !== undefined) try { closeSync(fd); } catch { /* nothing to close */ }
  }
}

/**
 * When the daemon last logged a failure to connect the Paseo tool bridge (epoch ms), or undefined when its log does not show one. Reads
 * the end of the log only; a line that is not JSON, or has no time, is skipped.
 */
export function lastBridgeFailure(file: string = daemonLogFile(), read: (file: string, bytes: number) => string = tailOf): number | undefined {
  let latest: number | undefined;
  for (const line of read(file, TAIL_BYTES).split('\n')) {
    if (!line.includes('tool bridge') && !line.includes('Conflicting Paseo tool')) continue;
    try {
      const entry = JSON.parse(line) as { time?: unknown; msg?: unknown; error?: unknown };
      const text = [entry.msg, typeof entry.error === 'string' ? entry.error : ''].filter(Boolean).join(' ');
      if (typeof entry.time === 'number' && isBridgeError(text) && (latest === undefined || entry.time > latest)) latest = entry.time;
    } catch {
      // the first line of the tail may be cut; others are whole
    }
  }
  return latest;
}

/** `lastBridgeFailure` of a file, read again only when the file has changed (size or time): the plugin asks every few seconds and the log is usually quiet. */
export function watchedBridgeFailure(file: string = daemonLogFile()): () => number | undefined {
  let seen: { key: string; value: number | undefined } | undefined;
  return () => {
    let key = '';
    try {
      const stat = statSync(file);
      key = `${stat.size}:${stat.mtimeMs}`;
    } catch {
      return undefined;
    }
    if (seen?.key !== key) seen = { key, value: lastBridgeFailure(file) };
    return seen.value;
  };
}

export type BridgeVerdict =
  /** The plugin handed the tools at or after the last bridge failure: nothing logged since says they are gone. */
  | { state: 'bound'; handedAt: number }
  /** The last bridge failure is newer than the tools the plugin handed out: the session has lost them. */
  | { state: 'stale'; handedAt: number; failedAt: number }
  /** There is no record of tools handed to this agent (the session has not been opened with the plugin). */
  | { state: 'none' };

/** The tools record against the log's last failure. `agentId` is the orchestrator the record must name. */
export function bridgeVerdict(record: ToolsRecord | undefined, agentId: string, failedAt: number | undefined): BridgeVerdict {
  if (!record || record.agentId !== agentId || !record.tools.includes('task_send')) return { state: 'none' };
  const handedAt = Date.parse(record.at);
  if (!Number.isFinite(handedAt)) return { state: 'none' };
  return failedAt !== undefined && failedAt > handedAt ? { state: 'stale', handedAt, failedAt } : { state: 'bound', handedAt };
}
