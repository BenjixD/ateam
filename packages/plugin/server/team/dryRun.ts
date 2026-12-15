// The plugin's dry-run setting: every team tool answers without acting, like iterm-mcp's ITERM_MCP_DRY_RUN. The routing eval
// sets it so that an orchestrator can call launch_member or task_send and nothing starts.
import type { AgentToolDefinition } from '@getpaseo/plugin/server';

export function dryRunAnswer(tool: string): string {
  return `Dry run: ${tool} was not executed. Stop here and say which tool you would have used and why.`;
}

/** The tool, answering with `dryRunAnswer` instead of running while `isDryRun()` is true (read on every call, so a settings change applies at once). */
export function withDryRun(tool: AgentToolDefinition, isDryRun: () => Promise<boolean>): AgentToolDefinition {
  return {
    ...tool,
    execute: async (input, context) => ((await isDryRun()) ? { text: dryRunAnswer(tool.name) } : tool.execute(input, context)),
  };
}
