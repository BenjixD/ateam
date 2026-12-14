// Reading an agent's timeline (`paseo logs --json`): its tool calls and what it said.
import { ORCHESTRATION_TOOLS } from '../server/team/providers';

export interface TimelineItem {
  type: string;
  text?: string;
  name?: string;
  status?: string;
  error?: unknown;
  detail?: any;
  [key: string]: unknown;
}

/** The tool without the form it has per provider: `paseo_task_send`, `mcp__paseo__task_send` and `paseo.task_send` are `task_send`. */
export function toolBase(name: string): string {
  return name.replace(/^mcp__paseo__/, '').replace(/^paseo[_.]/, '');
}

/** A tool the agent called. `agent_message` is Paseo showing a queued message arriving (spike S4), not a call. */
export const isToolCall = (item: TimelineItem) => item.type === 'tool_call' && typeof item.name === 'string' && item.name !== ARRIVAL;

export const ARRIVAL = 'agent_message';

/** The text of a message that arrived in the timeline: a queued task prompt shows as an `agent_message` tool_call. */
export const arrivalText = (item: TimelineItem): string | undefined =>
  item.type === 'tool_call' && item.name === ARRIVAL ? String(item.detail?.text ?? '') : undefined;

export const toolCalls = (items: TimelineItem[], base?: string | RegExp): TimelineItem[] =>
  items.filter(item => isToolCall(item) && (base === undefined || (typeof base === 'string' ? toolBase(item.name!) === base : base.test(toolBase(item.name!)))));

export const assistantTexts = (items: TimelineItem[]): string[] =>
  items.filter(item => item.type === 'assistant_message' && typeof item.text === 'string').map(item => item.text!);

/** What a tool call returned, as text. */
export function outputOf(item: TimelineItem): string {
  const detail = item.detail;
  const out = detail?.output ?? detail?.result ?? detail;
  return typeof out === 'string' ? out : JSON.stringify(out ?? '');
}

/** The whole item as text, to look for a file name or a marker in it. */
export const textOf = (item: TimelineItem): string => JSON.stringify(item);

export const failed = (item: TimelineItem): boolean =>
  isToolCall(item) && (item.status === 'failed' || item.status === 'error' || (item.error !== null && item.error !== undefined && item.error !== false));

/** Paseo's own orchestration tools: members must not have them (spike S3, design 3). */
export const isPaseoOrchestrationTool = (name: string): boolean => ORCHESTRATION_TOOLS.includes(toolBase(name));

/** Shell, file-reading and search tools, in every provider's name for them. */
export const WORK_TOOL = /^(shell|bash|codexbash|read|grep|glob|search|find|ls|list)$/i;

/** A turn cut short: opencode reports "interrupted execution"; other providers say canceled or aborted. */
export const INTERRUPTED = /interrupted execution|"status":"(canceled|cancelled|aborted)"|turn (was )?(canceled|cancelled|interrupted)|user (canceled|cancelled|interrupted)/i;
