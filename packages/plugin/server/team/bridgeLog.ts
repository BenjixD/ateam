// What Paseo's daemon log says about the tool bridge. The bridge binds an OpenCode session to its Paseo tools; after the OpenCode event
// stream stalls, Paseo's reconnect POSTs `/api/rpc/paseo.bridge/bind`, OpenCode answers HTTP 400 and the daemon logs "OpenCode reconnect
// reconciliation failed ... Cannot connect the Paseo tool bridge". The session then has no `paseo_*` tools until it is reopened, and nothing
// else says so: the plugin's record of the tools it handed out (`orchestrator-tools.json`) is written at open and stays true-looking.
// These two functions read that one signal; `bridgeVerdict` sets it against the record.
import { closeSync, openSync, readSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { ToolsRecord } from '../autostart/watchdog';

const FAILURE = 'Cannot connect the Paseo tool bridge';

/** The failure of the bind itself. Not "Conflicting Paseo tool definition" (only a server restart cures that) and not a server that cannot be reached at all. */
export const isBridgeFailure = (message: string): boolean => message.includes(FAILURE) && !message.includes('Cannot reach OpenCode v2 server');

/** How much of the end of the log is read: a stall and its failure are minutes apart, and the log is many megabytes. */
const TAIL_BYTES = 4_000_000;

/** Paseo's daemon log (`$PASEO_HOME/daemon.log`, else `~/.paseo/daemon.log`). */
export function daemonLogFile(env: NodeJS.ProcessEnv = process.env, home: string = homedir()): string {
  return join(env.PASEO_HOME?.trim() || join(home, '.paseo'), 'daemon.log');
}

/** `length` bytes of a file from `from` as text, or '' when it cannot be read. */
function readRange(file: string, from: number, length: number): string {
  let fd: number | undefined;
  try {
    fd = openSync(file, 'r');
    const buffer = Buffer.alloc(length);
    const got = readSync(fd, buffer, 0, length, from);
    return buffer.toString('utf8', 0, got);
  } catch {
    return '';
  } finally {
    if (fd !== undefined) try { closeSync(fd); } catch { /* nothing to close */ }
  }
}

/** The last `bytes` of a file as text, or '' when it cannot be read. */
function tailOf(file: string, bytes: number): string {
  try {
    const size = statSync(file).size;
    const length = Math.min(size, bytes);
    return readRange(file, size - length, length);
  } catch {
    return '';
  }
}

/** The newest bridge failure in some lines of the daemon log (epoch ms). A line that is not JSON, or has no time, is skipped. */
function failureIn(text: string): number | undefined {
  let latest: number | undefined;
  for (const line of text.split('\n')) {
    if (!line.includes(FAILURE)) continue;
    try {
      const entry = JSON.parse(line) as { time?: unknown; msg?: unknown; error?: unknown };
      const message = [entry.msg, typeof entry.error === 'string' ? entry.error : ''].filter(Boolean).join(' ');
      if (typeof entry.time === 'number' && isBridgeFailure(message) && (latest === undefined || entry.time > latest)) latest = entry.time;
    } catch {
      // the first line of a tail may be cut; the others are whole
    }
  }
  return latest;
}

/** When the daemon last logged a failure to connect the Paseo tool bridge (epoch ms), or undefined when the end of its log does not show one. */
export function lastBridgeFailure(file: string = daemonLogFile(), read: (file: string, bytes: number) => string = tailOf): number | undefined {
  return failureIn(read(file, TAIL_BYTES));
}

/**
 * `lastBridgeFailure` for a caller that asks every few seconds: the end of the log is read once, then only what was appended since (the
 * log grows all the time, but most of it is not about the bridge). The newest failure seen is kept, so one that scrolls out of the window
 * is not forgotten; a log that got shorter (rotated) is read from its end again.
 */
export function watchedBridgeFailure(file: string = daemonLogFile()): () => number | undefined {
  let offset = 0;
  let value: number | undefined;
  let started = false;
  return () => {
    let size: number;
    try {
      size = statSync(file).size;
    } catch {
      return value;
    }
    if (!started || size < offset) {
      value = Math.max(value ?? 0, lastBridgeFailure(file) ?? 0) || undefined;
      started = true;
      offset = size;
      return value;
    }
    if (size === offset) return value;
    const chunk = readRange(file, offset, size - offset);
    // Only whole lines count: a line still being written is read with the next chunk.
    const whole = chunk.lastIndexOf('\n') + 1;
    offset += Buffer.byteLength(chunk.slice(0, whole));
    const found = failureIn(chunk.slice(0, whole));
    if (found !== undefined && (value === undefined || found > value)) value = found;
    return value;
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
