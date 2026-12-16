import { defineSettings } from '@getpaseo/plugin';
import { z } from 'zod';

/** Where the iterm-mcp CLI is built on this machine (a `.js` file is run with node). */
export const DEFAULT_ITERM_CLI = '/Users/benjaminzhao/projects/iterm-mcp/build/index.js';

export const settingsSchema = z.object({
  /** Replaces `~/.config/agent-teams/templates` when set. */
  templatesFolder: z.string().default(''),
  /** The iterm-mcp CLI that opens and closes panes. */
  itermCli: z.string().default(DEFAULT_ITERM_CLI),
  /** Open a pane for every opencode team member. */
  openPanes: z.boolean().default(true),
  /**
   * `idle`: when members finish, an orchestrator that is the user's own session and has been idle for a while is sent one prompt
   * with the news (no polling: nothing runs while nothing changed). `off`: the news waits until the user writes or the
   * orchestrator calls a task tool.
   */
  wakeOrchestrator: z.enum(['idle', 'off']).default('idle'),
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
