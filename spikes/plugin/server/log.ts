// Spike log: one JSON line per observation in ~/.agent-teams-spike/log.jsonl, also echoed to the plugin log.
import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

export const SPIKE_HOME = process.env.AGENT_TEAMS_SPIKE_HOME ?? path.join(homedir(), ".agent-teams-spike");
const LOG_FILE = path.join(SPIKE_HOME, "log.jsonl");

export function log(spike: string, event: string, data: Record<string, unknown> = {}): void {
  const line = JSON.stringify({ at: new Date().toISOString(), spike, event, ...data });
  try {
    mkdirSync(SPIKE_HOME, { recursive: true });
    appendFileSync(LOG_FILE, `${line}\n`);
  } catch (error) {
    console.error(`agent-teams-spike: cannot write ${LOG_FILE}: ${String(error)}`);
  }
  console.log(`agent-teams-spike ${line}`);
}

export interface SpikeConfig {
  /** S5: what to do with permission requests. `observe` only logs them. */
  permissions: "observe" | "allow" | "deny";
  /** S1 and S6: open an iTerm window for each new opencode agent (macOS only). */
  openPanes: boolean;
  /** S1: the command a pane runs; `{sessionId}` is replaced. */
  paneCommand: string;
}

const DEFAULTS: SpikeConfig = { permissions: "observe", openPanes: false, paneCommand: "opencode --session {sessionId}" };

/** Read on every use, so edits to config.json apply without reloading the plugin. */
export function readConfig(): SpikeConfig {
  try {
    const raw = JSON.parse(readFileSync(path.join(SPIKE_HOME, "config.json"), "utf8")) as Partial<SpikeConfig>;
    return { ...DEFAULTS, ...raw };
  } catch {
    return DEFAULTS;
  }
}

/** First `max` characters, for logging text without flooding the file. */
export function clip(text: unknown, max = 200): string {
  const s = typeof text === "string" ? text : JSON.stringify(text) ?? "";
  return s.length > max ? `${s.slice(0, max)}…` : s;
}
