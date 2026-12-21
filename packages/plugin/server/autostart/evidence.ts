// What the autostart job writes next to a failure it cannot explain ("paseo unknown", "opencode slow to answer"): the load on the machine, the
// busiest processes and, for the opencode server, whether it is idle or spinning. Read-only and bounded: `ps`, `lsof` and one one-second
// `sample` (macOS) of the one process that is the server. It kills nothing and signals nothing.
// Own design for the team (the process view of the pstack idea, S3), not pstack text; pinned reading: aa9d1df. Where it disagrees with an
// upstream rule, this file and the team's own rules win.
import { cpus, loadavg } from 'node:os';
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

/** The top of stack of a macOS `sample` report as "idle in kevent64: 97 %" or "busy in <fn>: N %". */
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
  return `${WAITING.test(top.name) ? 'idle in' : 'busy in'} ${top.name}: ${Math.round((top.count / total) * 100)} %`;
}

/** The five processes using the most CPU, from `ps -Ao pid=,pcpu=,etime=,comm=`. */
export function busiest(psOutput: string, top = 5): string[] {
  return psOutput.split('\n').map(line => /^\s*(\d+)\s+([\d.]+)\s+(\S+)\s+(.+?)\s*$/.exec(line)).filter((m): m is RegExpExecArray => !!m)
    .map(m => ({ pid: m[1], cpu: Number(m[2]), up: m[3], name: m[4].split('/').pop() ?? m[4] }))
    .sort((a, b) => b.cpu - a.cpu).slice(0, top).map(p => `${p.name} (pid ${p.pid}, ${p.cpu} % cpu, up ${p.up})`);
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
        const sampled = await deps.exec('sample', [pids[0], '1'], { timeoutMs: SAMPLE_MS });
        const verdict = sampled.code === 0 ? reduceSample(sampled.stdout) : undefined;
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
