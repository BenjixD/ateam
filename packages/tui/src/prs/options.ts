export const DEFAULT_POLL_MINUTES = 30;
/** GitHub is never polled faster than this, whatever the option says. */
export const MIN_POLL_MINUTES = 5;

export interface PrOptions {
  pollMs: number;
  /** The `itermMcp` option as given (undefined: actions.ts's resolveItermMcp finds it). */
  itermMcp: string | undefined;
}

/** Reads the PR section's options from the plugin's `cli.json` options: `prPollMinutes` (default 30, at least 5) and `itermMcp` (the command that runs iterm-mcp). */
export function resolvePrOptions(options: Record<string, unknown> | undefined): PrOptions {
  const raw = options?.prPollMinutes;
  const minutes = typeof raw === 'number' && Number.isFinite(raw) ? Math.max(MIN_POLL_MINUTES, raw) : DEFAULT_POLL_MINUTES;
  const itermMcp = typeof options?.itermMcp === 'string' && options.itermMcp.trim() ? options.itermMcp.trim() : undefined;
  return { pollMs: minutes * 60_000, itermMcp };
}
