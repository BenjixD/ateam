// `agent-teams autostart install | uninstall | status`: the launchd job (macOS) that brings Paseo up at login.
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { safeMessage } from '../shared/redact';
import type { Exec } from './exec';
import { lastRun, type LastRun, logFile, logsDir } from './log';
import { buildPlist, jobPath, LABEL, launchAgentsDir, plistPath } from './plist';

export interface InstallEnv {
  exec: Exec;
  /** `launchctl`'s `gui/<uid>` domain target. */
  domain: string;
  /** The folder the plist goes in (default ~/Library/LaunchAgents). */
  dir?: string;
  env?: NodeJS.ProcessEnv;
  home?: string;
  platform?: NodeJS.Platform;
}

const LAUNCHCTL_MS = 15_000;

const dirOf = (e: InstallEnv) => e.dir ?? launchAgentsDir(e.home ?? homedir());
const launchctl = (e: InstallEnv, args: string[]) => e.exec('launchctl', args, { timeoutMs: LAUNCHCTL_MS });

async function isLoaded(e: InstallEnv): Promise<boolean> {
  return (await launchctl(e, ['print', `${e.domain}/${LABEL}`])).code === 0;
}

export interface InstallOptions {
  /** The program locations to put on the job's PATH (resolved by the caller: `which paseo`, `which opencode`). */
  paseo?: string;
  opencode?: string;
  node: string;
  bundle: string;
  dryRun?: boolean;
}

export interface Outcome {
  ok: boolean;
  lines: string[];
}

function expectedPlist(e: InstallEnv, o: InstallOptions): string {
  const home = e.home ?? homedir();
  return buildPlist({ node: o.node, bundle: o.bundle, path: jobPath([o.node, o.paseo, o.opencode]), home, logsDir: logsDir(e.env) });
}

export async function installAutostart(e: InstallEnv, o: InstallOptions): Promise<Outcome> {
  if ((e.platform ?? process.platform) !== 'darwin') return { ok: false, lines: ['autostart uses launchd, so it is macOS only.'] };
  if (!existsSync(o.bundle)) return { ok: false, lines: [`${o.bundle} does not exist: build the CLI first (npm run build in packages/plugin) and run this from that build.`] };
  const file = plistPath(dirOf(e));
  const want = expectedPlist(e, o);
  const have = existsSync(file) ? readFileSync(file, 'utf8') : undefined;
  const loaded = await isLoaded(e);
  const same = have === want;
  if (o.dryRun) {
    return { ok: true, lines: [`would ${same && loaded ? 'leave' : 'write'} ${file} and ${same && loaded ? 'leave the job loaded' : 'load it with launchctl bootstrap'} (dry run: nothing changed)`] };
  }
  if (same && loaded) return { ok: true, lines: [`already installed and loaded (${file}); nothing changed.`] };
  try {
    mkdirSync(dirOf(e), { recursive: true });
    mkdirSync(logsDir(e.env), { recursive: true });
    if (loaded) await launchctl(e, ['bootout', `${e.domain}/${LABEL}`]);
    writeFileSync(file, want, { mode: 0o644 });
  } catch (error) {
    return { ok: false, lines: [`could not write ${file}: ${safeMessage(error)}`] };
  }
  const boot = await launchctl(e, ['bootstrap', e.domain, file]);
  if (boot.code !== 0) return { ok: false, lines: [`wrote ${file}, but launchctl bootstrap failed (exit ${boot.code}): ${(boot.stderr || boot.stdout).trim().split('\n')[0] ?? ''}`] };
  return { ok: true, lines: [`installed ${file} and loaded it: Paseo is started at every login (the job runs once now; it does nothing when Paseo and opencode are already up).`] };
}

export async function uninstallAutostart(e: InstallEnv, options: { dryRun?: boolean } = {}): Promise<Outcome> {
  if ((e.platform ?? process.platform) !== 'darwin') return { ok: false, lines: ['autostart uses launchd, so it is macOS only.'] };
  const file = plistPath(dirOf(e));
  const loaded = await isLoaded(e);
  const present = existsSync(file);
  if (!loaded && !present) return { ok: true, lines: ['not installed; nothing to remove.'] };
  if (options.dryRun) return { ok: true, lines: [`would ${loaded ? 'unload the job and ' : ''}remove ${file} (dry run: nothing changed)`] };
  const lines: string[] = [];
  if (loaded) {
    const out = await launchctl(e, ['bootout', `${e.domain}/${LABEL}`]);
    if (out.code !== 0) return { ok: false, lines: [`launchctl bootout failed (exit ${out.code}): ${(out.stderr || out.stdout).trim().split('\n')[0] ?? ''}; the plist was left in place.`] };
    lines.push('unloaded the job');
  }
  if (present) {
    rmSync(file, { force: true });
    lines.push(`removed ${file}`);
  }
  return { ok: true, lines: [`${lines.join(' and ')}. Paseo and opencode, if running, were left as they are.`] };
}

export interface Status {
  platform: string;
  installed: boolean;
  plist: string;
  current: boolean | undefined;
  loaded: boolean;
  lastExit?: string;
  lastRun?: LastRun;
  daemon: string;
  opencode: string;
}

export async function statusAutostart(e: InstallEnv, o: Pick<InstallOptions, 'node' | 'bundle' | 'paseo' | 'opencode'>, probe: { paseo?: string; opencode?: string; answers: (url: string, ms: number) => Promise<boolean> }): Promise<Status> {
  const file = plistPath(dirOf(e));
  const installed = existsSync(file);
  const printed = await launchctl(e, ['print', `${e.domain}/${LABEL}`]);
  const loaded = printed.code === 0;
  const lastExit = /last exit code = (\d+|\(never exited\))/.exec(printed.stdout)?.[1];
  const daemon = await e.exec(probe.paseo ?? 'paseo', ['daemon', 'status', '--json'], { timeoutMs: 30_000 });
  let daemonText = 'not running';
  if (daemon.code === 127) daemonText = 'paseo not found';
  else if (daemon.timedOut) daemonText = 'did not answer';
  else if (daemon.code === 0) {
    try {
      const parsed = JSON.parse(daemon.stdout) as { localDaemon?: string; pid?: number; listen?: string };
      if (parsed.localDaemon === 'running') daemonText = `running (pid ${parsed.pid}, ${parsed.listen})`;
    } catch {
      daemonText = 'status unreadable';
    }
  }
  const oc = await e.exec(probe.opencode ?? 'opencode', ['service', 'status'], { timeoutMs: 30_000 });
  const url = oc.code === 0 ? /https?:\/\/[^\s"']+/.exec(oc.stdout)?.[0] : undefined;
  let ocText = oc.code === 127 ? 'opencode not found' : oc.timedOut ? 'did not answer' : 'not running';
  if (url) ocText = (await probe.answers(url, 3000)) ? `running (${url})` : `listed at ${url} but not answering`;
  return {
    platform: e.platform ?? process.platform,
    installed,
    plist: file,
    current: installed ? readFileSync(file, 'utf8') === expectedPlist(e, o) : undefined,
    loaded,
    ...(lastExit ? { lastExit } : {}),
    lastRun: lastRun(logFile(e.env)),
    daemon: daemonText,
    opencode: ocText,
  };
}

export function describeStatus(s: Status): string {
  const job = s.installed ? `installed${s.current === false ? ' (the plist differs from what install would write: run install again)' : ''}, ${s.loaded ? 'loaded' : 'NOT loaded'}${s.lastExit ? `, last exit code ${s.lastExit}` : ''}` : s.loaded ? 'loaded, but the plist is gone' : 'not installed';
  const run = s.lastRun ? `${s.lastRun.at} ${s.lastRun.result}: ${s.lastRun.summary}` : 'never (no autostart.log yet)';
  return `autostart: ${job}\nlast run: ${run}\npaseo daemon: ${s.daemon}\nopencode server: ${s.opencode}\n`;
}
