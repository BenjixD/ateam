// ~/.agent-teams/logs/autostart.log: one line per step, never a secret (every line goes through redactSecrets).
import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { agentTeamsHome } from '../shared';
import { redactSecrets } from '../shared/redact';

export const logsDir = (env: NodeJS.ProcessEnv = process.env): string => join(agentTeamsHome(env), 'logs');
export const logFile = (env: NodeJS.ProcessEnv = process.env): string => join(logsDir(env), 'autostart.log');

const LOG_MAX = 512 * 1024;
const LOG_KEEP = 128 * 1024;

/** A logger that appends to the file; the file is cut to its last 128 KB when it passes 512 KB. */
export function fileLogger(file: string, now: () => Date = () => new Date()): (line: string) => void {
  mkdirSync(join(file, '..'), { recursive: true });
  try {
    if (existsSync(file) && statSync(file).size > LOG_MAX) writeFileSync(file, readFileSync(file, 'utf8').slice(-LOG_KEEP).replace(/^[^\n]*\n/, ''));
  } catch {
    // an unreadable log is appended to anyway
  }
  return line => {
    try {
      appendFileSync(file, `${now().toISOString()} ${redactSecrets(line)}\n`, { mode: 0o600 });
    } catch {
      // logging must never fail the job
    }
  };
}

export interface LastRun {
  at: string;
  /** `ok` or `failed`, from the job's last "done" line. */
  result: 'ok' | 'failed' | 'unfinished';
  summary: string;
}

/** The newest run in the log: its start, and how it ended (`unfinished` when only the start is there). */
export function lastRun(file: string): LastRun | undefined {
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch {
    return undefined;
  }
  const lines = text.split('\n').filter(l => /^\S+ run (start|done)/.test(l));
  const last = lines[lines.length - 1];
  if (!last) return undefined;
  const [at, , kind, ...rest] = last.split(' ');
  if (kind === 'start') return { at, result: 'unfinished', summary: 'started, no end recorded' };
  const body = rest.join(' ');
  return { at, result: /^failed/.test(body) ? 'failed' : 'ok', summary: body.replace(/^(ok|failed):?\s*/, '') };
}
