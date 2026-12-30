// Running a command with a limit: the autostart job talks to `paseo`, `opencode` and `launchctl`, and none of them may hold it up.
import { spawn } from 'node:child_process';

export interface ExecResult {
  /** The exit code; 127 when the program could not be started, null when it was killed. */
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

export type Exec = (file: string, args: string[], options: { timeoutMs: number; env?: NodeJS.ProcessEnv }) => Promise<ExecResult>;

// `paseo ls -a --json` is more than 140 KB on a machine with a few hundred agents: a cap that cuts it makes the JSON unreadable (`aoo list` said `unknown`).
const OUTPUT_MAX = 8 * 1024 * 1024;

/** The real `Exec`: output is capped, and a program that runs past `timeoutMs` is killed (SIGTERM, then SIGKILL). */
export const runCommand: Exec = (file, args, { timeoutMs, env }) => new Promise(resolve => {
  let stdout = '';
  let stderr = '';
  let timedOut = false;
  let settled = false;
  const finish = (result: ExecResult) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    clearTimeout(killer);
    resolve(result);
  };
  let killer: NodeJS.Timeout | undefined;
  let child: ReturnType<typeof spawn>;
  try {
    child = spawn(file, args, { env: env ?? process.env, stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (error) {
    resolve({ code: 127, stdout: '', stderr: (error as Error).message, timedOut: false });
    return;
  }
  const timer = setTimeout(() => {
    timedOut = true;
    child.kill('SIGTERM');
    killer = setTimeout(() => child.kill('SIGKILL'), 2000);
    // A program that ignores both is given up on, not waited for.
    setTimeout(() => finish({ code: null, stdout, stderr, timedOut }), 4000).unref();
  }, timeoutMs);
  child.stdout?.on('data', chunk => { if (stdout.length < OUTPUT_MAX) stdout += chunk; });
  child.stderr?.on('data', chunk => { if (stderr.length < OUTPUT_MAX) stderr += chunk; });
  child.on('error', error => finish({ code: 127, stdout, stderr: stderr || error.message, timedOut }));
  child.on('close', code => finish({ code, stdout, stderr, timedOut }));
});
