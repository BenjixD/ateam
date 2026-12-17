import type { PrStatus } from './types';

/** Runs a command without a shell; resolves with its exit code and first stderr line. */
export type RunCommand = (command: string, args: string[]) => Promise<{ code: number; stderr: string }>;

export interface ActionResult { ok: boolean; message: string }

const SESSION_ID = /^[A-Za-z0-9-]+$/;

export function openUrlCommand(url: string, platform: string = process.platform): { command: string; args: string[] } {
  const parsed = new URL(url);
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') throw new Error(`not a web address: ${url}`);
  if (platform === 'darwin') return { command: 'open', args: [url] };
  if (platform === 'win32') return { command: 'cmd', args: ['/c', 'start', '', url] };
  return { command: 'xdg-open', args: [url] };
}

/** `<itermMcp> pane focus <id>`. `itermMcp` may carry arguments, e.g. `node /path/to/build/index.js`. */
export function focusPaneCommand(itermMcp: string, sessionId: string): { command: string; args: string[] } {
  if (!SESSION_ID.test(sessionId)) throw new Error(`not an iTerm session id: ${sessionId}`);
  const [command, ...lead] = itermMcp.split(/\s+/).filter(Boolean);
  if (!command) throw new Error('no iterm-mcp command');
  return { command, args: [...lead, 'pane', 'focus', sessionId] };
}

async function run(runCommand: RunCommand, { command, args }: { command: string; args: string[] }, done: string, failed: string): Promise<ActionResult> {
  try {
    const { code, stderr } = await runCommand(command, args);
    return code === 0 ? { ok: true, message: done } : { ok: false, message: `${failed}: ${stderr.split('\n')[0] || `exit ${code}`}` };
  } catch (error) {
    return { ok: false, message: `${failed}: ${error instanceof Error ? error.message : String(error)}` };
  }
}

export function openPr(pr: Pick<PrStatus, 'url' | 'number'>, runCommand: RunCommand): Promise<ActionResult> {
  let cmd;
  try { cmd = openUrlCommand(pr.url); } catch (error) { return Promise.resolve({ ok: false, message: `Open PR #${pr.number}: ${(error as Error).message}` }); }
  return run(runCommand, cmd, `Opened PR #${pr.number}`, `Open PR #${pr.number}`);
}

/** Focuses the iTerm pane of `member`; `members` is the snapshot's members. */
export function focusMemberPane(
  member: string,
  members: { label: string; paneSessionId?: string }[],
  itermMcp: string,
  runCommand: RunCommand,
): Promise<ActionResult> {
  const paneSessionId = members.find(m => m.label === member)?.paneSessionId;
  if (!paneSessionId) return Promise.resolve({ ok: false, message: `Focus pane: ${member} has no pane` });
  let cmd;
  try { cmd = focusPaneCommand(itermMcp, paneSessionId); } catch (error) { return Promise.resolve({ ok: false, message: `Focus pane: ${(error as Error).message}` }); }
  return run(runCommand, cmd, `Focused ${member}`, `Focus ${member}`);
}
