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
        if (id of s) is "${paneId.replace(/[^\w:-]/g, '')}" then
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

/** iTerm names a pane `w0t1p0:<uuid>` in $ITERM_SESSION_ID; the session's own id, which `pane focus` looks up, is the uuid. */
export const paneOf = (id: string): string => id.replace(/^w\d+t\d+p\d+:/, '');

/** The command that runs an iterm-mcp CLI: a `.js` file goes through node, anything else is a binary. */
const command = (cli: string): [string, string[]] => (/\.m?js$/.test(cli) ? ['node', [cli]] : [cli, []]);

/**
 * `iterm-mcp pane focus <id> --json`: the configured CLI (default: the build on this machine), then `iterm-mcp` on PATH, then the same
 * through osascript. A pane that is not open ends it at once: no other way finds it either.
 */
export async function focusPane(rawId: string, cli: string = DEFAULT_ITERM_CLI, run: Exec = exec): Promise<void> {
  if (!/^[\w:-]+$/.test(rawId)) throw new Error(`not an iTerm session id: ${rawId}`);
  const paneId = paneOf(rawId);
  for (const candidate of cli === 'iterm-mcp' ? [cli] : [cli, 'iterm-mcp']) {
    const [file, lead] = command(candidate);
    try {
      await run(file, [...lead, 'pane', 'focus', paneId, '--json']);
      return;
    } catch (error) {
      if (/not found/i.test((error as Error).message) && !/command not found|no such file|cannot find module/i.test((error as Error).message)) throw error;
    }
  }
  await run('osascript', ['-e', focusScript(paneId)]);
}

/** What a click or a palette command calls; failures are shown by the caller, never thrown. */
export interface Actions {
  openPr(url: string): void;
  focusPane(label: string, paneId?: string): void;
}
