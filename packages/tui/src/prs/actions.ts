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

export const DEFAULT_ITERM_MCP_CLI = '/Users/benjaminzhao/projects/iterm-mcp/build/index.js';

/**
 * The command that runs iterm-mcp: the `itermMcp` option if set, else the built CLI at its default path if that file exists
 * (a `.js` file is run with node), else `iterm-mcp` on PATH.
 */
export function resolveItermMcp(option: string | undefined, exists: (path: string) => boolean): string {
  if (option?.trim()) return option.trim();
  return exists(DEFAULT_ITERM_MCP_CLI) ? `node ${DEFAULT_ITERM_MCP_CLI}` : 'iterm-mcp';
}

/** `<itermMcp> pane focus <id> --json`. `itermMcp` may carry arguments, e.g. `node /path/to/build/index.js`. */
export function focusPaneCommand(itermMcp: string, sessionId: string): { command: string; args: string[] } {
  if (!SESSION_ID.test(sessionId)) throw new Error(`not an iTerm session id: ${sessionId}`);
  const [command, ...lead] = itermMcp.split(/\s+/).filter(Boolean);
  if (!command) throw new Error('no iterm-mcp command');
  return { command, args: [...lead, 'pane', 'focus', sessionId, '--json'] };
}

async function run(runCommand: RunCommand, { command, args }: { command: string; args: string[] }, done: string, failed: string): Promise<ActionResult> {
  try {
    const { code, stderr } = await runCommand(command, args);
    if (code === 0) return { ok: true, message: done };
    const line = stderr.split('\n')[0].replace(/^iterm-mcp: /, '');
    return { ok: false, message: `${failed}: ${/not found/i.test(line) ? 'its pane is closed' : line || `exit ${code}`}` };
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
