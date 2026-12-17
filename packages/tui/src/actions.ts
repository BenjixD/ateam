// The two things the sidebar does besides show: open a PR in the browser, and bring a member's iTerm pane to the front.
import { execFile } from 'node:child_process';

export type Exec = (file: string, args: string[]) => Promise<string>;

export const exec: Exec = (file, args) =>
  new Promise((resolve, reject) => {
    execFile(file, args, { timeout: 30_000 }, (error, stdout, stderr) => {
      if (error) reject(new Error((stderr || error.message).trim().split('\n')[0] || 'failed'));
      else resolve(stdout);
    });
  });

/** Where the iterm-mcp CLI is built on this machine (a `.js` file is run with node), as in the Paseo plugin's `itermCli` setting. */
export const DEFAULT_ITERM_CLI = '/Users/benjaminzhao/projects/iterm-mcp/build/index.js';

const SAFE_URL = /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+$/;

export async function openPr(url: string, run: Exec = exec): Promise<void> {
  if (!SAFE_URL.test(url)) throw new Error(`not a GitHub PR url: ${url}`);
  await run('open', [url]);
}

/** The AppleScript `pane focus` runs, for a machine whose iterm-mcp CLI has no such command yet. */
export const focusScript = (paneId: string): string =>
  `tell application "iTerm2"
  repeat with w in windows
    repeat with t in tabs of w
      repeat with s in sessions of t
        if (id of s) is "${paneId.replace(/[^\w-]/g, '')}" then
          activate
          select w
          select t
          select s
          return "ok"
        end if
      end repeat
    end repeat
  end repeat
  error "iTerm session not found"
end tell`;

/** `iterm-mcp pane focus <id>`; when the CLI is not there or does not know `pane focus`, the same through osascript. */
export async function focusPane(paneId: string, cli: string = DEFAULT_ITERM_CLI, run: Exec = exec): Promise<void> {
  if (!/^[\w-]+$/.test(paneId)) throw new Error(`not an iTerm session id: ${paneId}`);
  const script = /\.m?js$/.test(cli);
  try {
    await run(script ? 'node' : cli, [...(script ? [cli] : []), 'pane', 'focus', paneId]);
  } catch (error) {
    if (/not found/i.test((error as Error).message)) throw error;
    await run('osascript', ['-e', focusScript(paneId)]);
  }
}

/** What a click or a palette command calls; failures are shown by the caller, never thrown. */
export interface Actions {
  openPr(url: string): void;
  focusPane(label: string, paneId?: string): void;
}
