// What the autostart job writes next to a failure it cannot explain ("paseo unknown", "opencode slow to answer"): the load on the machine, the
// busiest processes and, for the opencode server, whether it is idle or spinning. Read-only and bounded: `ps`, `lsof` and one one-second
// `sample` (macOS) of the one process that is the server. It kills nothing and sends no signal. `sample` does pause the server's threads
// now and then for that one second, and by default it also writes its full report into /tmp: so it is told to write into a folder of its own
// (private, new for each run), which is read, reduced to one line and removed again; the report itself is never kept or logged.
// Own design for the team (the process view of the pstack idea, S3), not pstack text; pinned reading: aa9d1df. Where it disagrees with an
// upstream rule, this file and the team's own rules win.
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { cpus, loadavg, tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Exec } from './exec';

export interface EvidenceDeps {
  exec: Exec;
  loadavg?: () => number[];
  cpuCount?: () => number;
  platform?: NodeJS.Platform;
}

const PS_MS = 3000;
const SAMPLE_MS = 8000;
/** The functions a process sits in when it is waiting for something to do. */
const WAITING = /^(kevent|kevent64|kevent_id|mach_msg|mach_msg2_trap|mach_msg_trap|__psynch_cvwait|__semwait_signal|_pthread_cond_wait|epoll_wait|poll|select|__select|__workq_kernreturn|__ulock_wait2?)$/;

/**
 * The most frequent top-of-stack frame of a macOS `sample` report, over all of the threads, as "most sampled frame kevent64 (a wait): 97 %".
 * It says what the samples mostly sat in, not that the whole server is idle.
 */
export function reduceSample(text: string): string | undefined {
  const at = text.indexOf('Sort by top of stack');
  if (at < 0) return undefined;
  const entries: Array<{ name: string; count: number }> = [];
  for (const line of text.slice(at).split('\n').slice(1)) {
    const found = /^\s+(\S+)\s.*?\s(\d+)\s*$/.exec(line);
    if (found) entries.push({ name: found[1], count: Number(found[2]) });
    else if (entries.length && !line.trim()) break;
  }
  const total = entries.reduce((sum, entry) => sum + entry.count, 0);
  if (!total) return undefined;
  const top = entries.reduce((best, entry) => (entry.count > best.count ? entry : best));
  return `most sampled frame ${top.name} (${WAITING.test(top.name) ? 'a wait' : 'running code'}): ${Math.round((top.count / total) * 100)} %`;
}

/** The five processes using the most CPU, from `ps -Ao pid=,pcpu=,etime=,comm=`. */
export function busiest(psOutput: string, top = 5): string[] {
  return psOutput.split('\n').map(line => /^\s*(\d+)\s+([\d.]+)\s+(\S+)\s+(.+?)\s*$/.exec(line)).filter((m): m is RegExpExecArray => !!m)
    .map(m => ({ pid: m[1], cpu: Number(m[2]), up: m[3], name: m[4].split('/').pop() ?? m[4] }))
    .sort((a, b) => b.cpu - a.cpu).slice(0, top).map(p => `${p.name} (pid ${p.pid}, ${p.cpu} % cpu, up ${p.up})`);
}

/** One second of `sample` on `pid`, its report written into a folder of its own, reduced and removed. */
async function sampleOf(exec: Exec, pid: string): Promise<string | undefined> {
  let folder: string | undefined;
  try {
    folder = mkdtempSync(join(tmpdir(), 'agent-teams-sample-'));
    const file = join(folder, 'report.txt');
    const sampled = await exec('sample', [pid, '1', '-file', file], { timeoutMs: SAMPLE_MS });
    return sampled.code === 0 ? reduceSample(readFileSync(file, 'utf8')) : undefined;
  } catch {
    return undefined;
  } finally {
    if (folder) rmSync(folder, { recursive: true, force: true });
  }
}

/** Lines for the log, each starting `evidence:`. Never throws; a part that cannot be read is left out. */
export async function collectEvidence(deps: EvidenceDeps, target: { url?: string } = {}): Promise<string[]> {
  const lines: string[] = [];
  try {
    const load = (deps.loadavg ?? loadavg)().map(n => n.toFixed(2));
    lines.push(`evidence: load average ${load.join(' ')} on ${(deps.cpuCount ?? (() => cpus().length))()} cpu(s)`);
    const ps = await deps.exec('ps', ['-Ao', 'pid=,pcpu=,etime=,comm='], { timeoutMs: PS_MS });
    const top = ps.code === 0 ? busiest(ps.stdout) : [];
    if (top.length) lines.push(`evidence: busiest processes: ${top.join('; ')}`);
    const port = target.url ? /:(\d+)(?:\/|$)/.exec(target.url)?.[1] : undefined;
    if (port && (deps.platform ?? process.platform) === 'darwin') {
      const owner = await deps.exec('lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-t'], { timeoutMs: PS_MS });
      const pids = owner.code === 0 ? [...new Set(owner.stdout.split('\n').map(l => l.trim()).filter(l => /^\d+$/.test(l)))] : [];
      if (pids.length === 1) {
        const verdict = await sampleOf(deps.exec, pids[0]);
        lines.push(`evidence: opencode server (pid ${pids[0]}, port ${port}): ${verdict ?? 'could not be sampled'}`);
      } else {
        lines.push(`evidence: opencode server on port ${port}: ${pids.length ? 'more than one process listens' : 'no process listens'}`);
      }
    }
  } catch (error) {
    lines.push(`evidence: could not be collected (${(error as Error).message.slice(0, 120)})`);
  }
  return lines;
}
