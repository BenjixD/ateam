// S6: can the plugin's process drive iTerm? Opens and closes a window through osascript.
// The real plugin will call the iterm-mcp CLI instead; this only proves the process may do it.
import { execCommand } from "@getpaseo/plugin/server";

const appleString = (s: string) => `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
const shellQuote = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/** Opens a window running `command` in `cwd`; returns iTerm's window id. */
export async function openWindow(title: string, cwd: string, command: string): Promise<string> {
  const script = [
    'tell application "iTerm2"',
    "  set w to (create window with default profile)",
    "  tell current session of w",
    `    set name to ${appleString(title)}`,
    `    write text ${appleString(`cd ${shellQuote(cwd)} && ${command}`)}`,
    "  end tell",
    "  return id of w",
    "end tell",
  ].join("\n");
  const { stdout } = await execCommand("osascript", ["-e", script], { timeout: 15_000 });
  return stdout.trim();
}

export async function closeWindow(windowId: string): Promise<void> {
  const script = `tell application "iTerm2" to close (first window whose id is ${Number(windowId)})`;
  await execCommand("osascript", ["-e", script], { timeout: 15_000 });
}
