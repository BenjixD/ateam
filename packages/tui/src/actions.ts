// The two things the sidebar does besides show: open a PR in the browser, and open a member's iTerm pane (or bring it to the front).
import { execFile } from 'node:child_process';

export type Exec = (file: string, args: string[]) => Promise<string>;

export const exec: Exec = (file, args) =>
  new Promise((resolve, reject) => {
    execFile(file, args, { timeout: 30_000 }, (error, stdout, stderr) => {
      if (error) reject(new Error((stderr || error.message).trim().split('\n')[0] || 'failed'));
      else resolve(stdout);
    });
  });

/** The plugin's command: `ateam`, or the `agent-teams` alias on a machine where `agent install` has not written the new shim yet. */
export const CLI_NAMES = ['ateam', 'agent-teams'] as const;

/** Runs the plugin's CLI: the one named, else `ateam` and, when that program is not installed, `agent-teams`. Any other failure is the command's own. */
export async function runCli(run: Exec, cli: string | undefined, args: string[]): Promise<string> {
  if (cli) return run(cli, args);
  try {
    return await run(CLI_NAMES[0], args);
  } catch (error) {
    if (!/ENOENT/.test((error as Error).message)) throw error;
    return run(CLI_NAMES[1], args);
  }
}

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

export interface OpenedPane {
  /** False: a pane was open already and was brought to the front. */
  opened: boolean;
  /** The member's agent is closed: its last session is shown as text, and nothing was restarted. */
  readOnly: boolean;
  /** What the pane is when it is not the live session (a snapshot of a member on another host): one line for the user. */
  note?: string;
}

/** What the user is told after a click that opened something: the plugin's note, or that the member is closed; nothing for a live pane. */
export const paneToast = (label: string, shown: OpenedPane): string | undefined => shown.note ?? (shown.readOnly ? `${label} is closed: showing its last session, read only` : undefined);

/**
 * The reason in a failure, as plain text: the daemon's RPC wrapper ("agent-teams: Request failed: ... requestType=plugin.rpc.invoke.request
 * code=handler_error"), the shell's "Command failed: ..." echo and a missing CLI never reach the user as they are.
 */
export function plainReason(raw: string): string {
  if (/ENOENT|not found/i.test(raw) && /\b(?:agent-teams|ateam)\b/.test(raw) && !/Request failed/.test(raw)) return 'the `ateam` command was not found: install it with `node dist/agent-teams.mjs agent install` in the agent-teams repo';
  const lines = raw.split('\n').map(line => line.trim()).filter(line => line && !/^Command failed:/i.test(line));
  const line = (lines.length ? lines[lines.length - 1]! : '')
    .replace(/^(?:error:\s*)?agent-teams:\s*/i, '')
    .replace(/^Request failed:\s*/i, '')
    .replace(/\s*requestType=\S+.*$/i, '')
    .replace(/\s*code=\S+\s*$/i, '')
    .trim();
  return line.replace(/[.\s]+$/, '') || 'the plugin gave no reason: run `ateam team pane <team> <member>` in a terminal to see why';
}

/** What the user is told when a click opened nothing: the plugin's one-line reason, in plain words. */
export const paneFailure = (label: string, error: unknown): string => `Could not open ${label}'s pane: ${plainReason(error instanceof Error ? error.message : String(error))}.`;

/**
 * A click on a member, whatever its state (running, idle, closed, retired): its pane, in front. The pane the snapshot names is
 * focused first (no daemon needed); when that is gone, or none is named, `ateam team pane <team> <member>` (or `agent-teams`) asks the plugin,
 * which opens one: opencode on the session, or the last session as read-only text for a closed or retired member. Only a click gets here:
 * the plugin opens no pane on its own.
 */
export async function openMemberPane(team: string, label: string, paneId: string | undefined, options: { itermCli?: string; agentTeamsCli?: string; run?: Exec } = {}): Promise<OpenedPane> {
  const run = options.run ?? exec;
  if (paneId) {
    try {
      await focusPane(paneId, options.itermCli ?? DEFAULT_ITERM_CLI, run);
      return { opened: false, readOnly: false };
    } catch (error) {
      if (!/not found/i.test((error as Error).message)) throw error;
    }
  }
  const stdout = await runCli(run, options.agentTeamsCli, ['team', 'pane', team, label, '--json']);
  try {
    const parsed = JSON.parse(stdout.trim().split('\n').pop() ?? '') as Partial<OpenedPane>;
    return { opened: parsed.opened !== false, readOnly: parsed.readOnly === true, ...(typeof parsed.note === 'string' && parsed.note ? { note: parsed.note } : {}) };
  } catch {
    return { opened: true, readOnly: false };
  }
}

/** What a click or a palette command calls; failures are shown by the caller, never thrown. */
export interface Actions {
  openPr(url: string): void;
  /** Opens the member's pane, or brings it to the front (`sessionID` is the orchestrator's session the sidebar is in). */
  openPane(sessionID: string, label: string, paneId?: string): void;
}
