// What the grader reports: checks, metrics, and the markdown rendering.

export type Severity = 'fail' | 'warn';

export interface Check {
  id: string;
  pass: boolean;
  severity: Severity;
  detail: string;
}

/** Tokens and cost of one agent, from Paseo's usage for it (the last snapshot it reported; see runData.ts). */
export interface AgentUsage {
  label: string;
  provider: string;
  inputTokens?: number;
  cachedInputTokens?: number;
  outputTokens?: number;
  costUsd?: number;
}

/**
 * Numbers for comparing runs. Tokens and cost are Paseo's per-agent usage, so compare a provider to itself; calls are
 * from the agents' timelines. Fields that don't apply or can't be known are left out.
 */
export interface RunMetrics {
  orchestrator?: string;
  playerProviders: string[];
  players: number;
  max?: number;
  /** The orchestrator's usage: what the iterm-mcp numbers measure. */
  costUsd?: number;
  inputTokens?: number;
  cacheReadTokens?: number;
  outputTokens?: number;
  /** All agents. */
  totalCostUsd?: number;
  /** Orchestrator turns (user prompts it ran on: its first, then one per plugin notice). */
  turns?: number;
  /** Read, Grep, Glob and Bash calls the orchestrator made itself after launching the players. */
  orchestratorWorkCalls: number;
  /** Distinct `[qN]` tags the orchestrator sent to players (calls that sent a message, if none had a tag). */
  rounds: number;
  /** Questions (messages with a `[qN]` tag, or all messages if none had one), counted per player. */
  questions: number;
  maxQuestionsForOnePlayer: number;
  orchestratorToolCalls: number;
  playerToolCalls: number;
  callsPerRound?: number;
  /** From the first question to the last task update, over rounds. */
  secondsPerRound?: number;
  wallSeconds?: number;
  /** Size of the plugin tool results the orchestrator received. */
  toolResultBytes: number;
  /** Permission requests the runner answered, by who asked for what: team tools are allowed by the plugin and never reach it. */
  approvalsSeen: number;
  tasksCreated: number;
  /** Queued prompts a player answered in one turn together with another (opencode and Codex merge them; Claude does not). */
  mergedReplies: number;
  usage: AgentUsage[];
}

export interface Report {
  dir: string;
  passed: boolean;
  checks: Check[];
  metrics: RunMetrics;
}

export function renderReport(report: Report): string {
  const icon = (c: Check) => (c.pass ? 'PASS' : c.severity === 'fail' ? 'FAIL' : 'WARN');
  const { usage, ...metrics } = report.metrics;
  return [
    `# Eval report: ${report.passed ? 'PASSED' : 'FAILED'}`,
    '',
    `Run: ${report.dir}`,
    '',
    '| Result | Check | Detail |',
    '| --- | --- | --- |',
    ...report.checks.map(c => `| ${icon(c)} | ${c.id} | ${c.detail.replace(/\|/g, '\\|').replace(/\n/g, ' ')} |`),
    '',
    '## Metrics',
    '',
    ...Object.entries(metrics).filter(([, v]) => v !== undefined).map(([k, v]) => `- ${k}: ${Array.isArray(v) ? v.join(', ') : v}`),
    '',
    '## Usage per agent',
    '',
    "Paseo's last usage snapshot for each agent: running totals for opencode; for Claude the tokens are of the last turn and the cost a running total; Codex reports no cost. Compare the orchestrator with the iterm-mcp numbers, not the players across providers.",
    '',
    '| Agent | Provider | Input | Cached | Output | Cost |',
    '| --- | --- | --- | --- | --- | --- |',
    ...usage.map(u => `| ${u.label} | ${u.provider} | ${u.inputTokens ?? ''} | ${u.cachedInputTokens ?? ''} | ${u.outputTokens ?? ''} | ${u.costUsd !== undefined ? `$${u.costUsd.toFixed(4)}` : ''} |`),
    '',
  ].join('\n');
}
