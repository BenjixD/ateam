// What started a turn, as far as the plugin can tell (see spend.ts for the kinds). Three sources, in this order:
//   1. the plugin itself: a prompt it queued is a `task` (a task, an update, a note) or a `plugin-restart` (it reloaded or replaced the
//      agent and sent the work again). It knows because it asked, before the turn began.
//   2. the prompt of the turn, read from the agent's timeline: Paseo marks a schedule fire and a change-request update, and the
//      plugin's own prompts say they were not typed.
//   3. a turn with no prompt in the timeline at all that nobody asked for: something started it that no one typed (an `event`).
// Anything else with a typed prompt is the `user`. A timeline that could not be read is `unknown`.
import type { Trigger } from './spend';

export interface TurnPrompt {
  /** The agent's timeline could be read. */
  read: boolean;
  /** The text of the first user message in the turn; absent: the turn has none. */
  text?: string;
}

const MARKER = /<paseo-message\s[^>]*kind="([a-z-]+)"/;
const LEGACY_SCHEDULE = /^<paseo-system>/;
const PLUGIN_PROMPT = /\(Sent by the plugin, not typed by the user\.|^\[(?:team|task T-\d+|agent-teams)[^\]]*\]/;

export function classifyTurn(expected: Extract<Trigger, 'task' | 'plugin-restart'> | undefined, prompt: TurnPrompt): Trigger {
  if (expected) return expected;
  if (!prompt.read) return 'unknown';
  if (prompt.text === undefined) return 'event';
  const marker = MARKER.exec(prompt.text)?.[1];
  if (marker === 'schedule' || LEGACY_SCHEDULE.test(prompt.text)) return 'schedule';
  if (marker === 'change-request-update') return 'event';
  if (marker === 'agent-message' || marker === 'agent-notification' || PLUGIN_PROMPT.test(prompt.text)) return 'task';
  return 'user';
}
