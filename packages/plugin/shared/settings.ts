import { defineSettings } from '@getpaseo/plugin';
import { z } from 'zod';

/** Where the iterm-mcp CLI is built on this machine (a `.js` file is run with node). */
export const DEFAULT_ITERM_CLI = '/Users/benjaminzhao/projects/iterm-mcp/build/index.js';

export const settingsSchema = z.object({
  /** Replaces `~/.config/agent-teams/templates` when set. */
  templatesFolder: z.string().default(''),
  itermCli: z.string().default(DEFAULT_ITERM_CLI),
  /**
   * `idle`: when members finish, an orchestrator that is the user's own session and has been idle for a while is sent one prompt
   * with the task updates (no polling: nothing runs while nothing changed). That prompt is a user message in the chat: Paseo and opencode
   * give a plugin no way to hide it. `notify`: nothing is sent to the chat; the user gets a Paseo notification instead, and the
   * orchestrator reads the task updates at the user's next message or its next task tool call. `off`: the task updates wait, with no notification.
   */
  wakeOrchestrator: z.enum(['idle', 'notify', 'off']).default('idle'),
  /** `approve_team` accepts the user's own explicit request (the template or the roles, counts and models named) as approval, without a proposal and a yes. */
  impliedApproval: z.boolean().default(true),
  /**
   * Minutes an always-on member can go with an orchestrator task open and no sign of life the plugin can see (a call of any plugin tool, a task_update with
   * progress included, or a turn start or end) before the plugin heals it: reload, restore or replace, and send the task again. The member's own shell and
   * Slack calls are not seen, so the communicator's rules have it send a progress task_update at least every 10 minutes during long work.
   */
  hungAfterMinutes: z.number().int().min(20).default(20),
  /** Every team tool answers without acting (the routing eval). Never for real work. */
  dryRun: z.boolean().default(false),
});

export type TeamSettings = z.output<typeof settingsSchema>;

export const teamSettings = defineSettings({
  id: 'general',
  scope: 'host',
  version: 1,
  schema: settingsSchema,
});
