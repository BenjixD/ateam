/**
 * The A2A v1.0 data model (https://a2a-protocol.org/v1.0.0/specification,
 * section 4.1) as JSON: camelCase fields, enums as proto names (TASK_STATE_*),
 * ISO 8601 UTC timestamps, no `kind` discriminators. Tasks are stored in
 * exactly these shapes. Change them only to follow the spec; the plugin's own
 * fields are in teamMeta.ts.
 */

export const A2A_PROTOCOL_VERSION = '1.0';

export const TASK_STATES = [
  'TASK_STATE_SUBMITTED',
  'TASK_STATE_WORKING',
  'TASK_STATE_INPUT_REQUIRED',
  'TASK_STATE_AUTH_REQUIRED',
  'TASK_STATE_COMPLETED',
  'TASK_STATE_FAILED',
  'TASK_STATE_CANCELED',
  'TASK_STATE_REJECTED',
] as const;

export type TaskState = (typeof TASK_STATES)[number];

export const TERMINAL_STATES: readonly TaskState[] = [
  'TASK_STATE_COMPLETED',
  'TASK_STATE_FAILED',
  'TASK_STATE_CANCELED',
  'TASK_STATE_REJECTED',
];

/** States where the task waits on the client (the sender) before it can go on. */
const INTERRUPTED_STATES: readonly TaskState[] = ['TASK_STATE_INPUT_REQUIRED', 'TASK_STATE_AUTH_REQUIRED'];

/** Completed, failed, canceled or rejected: nothing more happens to the task. */
export const isTerminalState = (state: TaskState | undefined): boolean => state !== undefined && TERMINAL_STATES.includes(state);

/** Waiting on the client (the sender): input or auth required. */
export const isInterruptedState = (state: TaskState): boolean => INTERRUPTED_STATES.includes(state);

export type Role = 'ROLE_USER' | 'ROLE_AGENT';

/** A Part has exactly one of these. */
export const PART_FIELDS = ['text', 'raw', 'url', 'data'] as const;

/** Exactly one of text, raw, url, data. */
export interface Part {
  text?: string;
  /** base64 */
  raw?: string;
  url?: string;
  data?: unknown;
  filename?: string;
  mediaType?: string;
  metadata?: Record<string, unknown>;
}

export interface Message {
  messageId: string;
  contextId?: string;
  taskId?: string;
  role: Role;
  parts: Part[];
  metadata?: Record<string, unknown>;
  extensions?: string[];
  referenceTaskIds?: string[];
}

export interface TaskStatus {
  state: TaskState;
  message?: Message;
  /** ISO 8601 UTC, e.g. 2026-12-05T10:30:00.000Z */
  timestamp?: string;
}

export interface Artifact {
  /** Unique within the task. */
  artifactId: string;
  name?: string;
  description?: string;
  /** At least one. */
  parts: Part[];
  metadata?: Record<string, unknown>;
  extensions?: string[];
}

export interface Task {
  id: string;
  contextId?: string;
  status: TaskStatus;
  artifacts?: Artifact[];
  history?: Message[];
  metadata?: Record<string, unknown>;
}

/** A member's interface URL in its Agent Card: the team and label, as the plugin's tools address it (there is no HTTP server, design 6.2). */
export function memberInterfaceUrl(teamId: string, label: string): string {
  return `agent-teams://${encodeURIComponent(teamId)}/agents/${encodeURIComponent(label)}`;
}

/** A2A 4.4.6 */
export interface AgentInterface {
  url: string;
  protocolBinding: string;
  protocolVersion: string;
  tenant?: string;
}

/** A2A 4.4.4 */
interface AgentExtension {
  uri?: string;
  description?: string;
  required?: boolean;
  params?: Record<string, unknown>;
}

/** A2A 4.4.3 */
interface AgentCapabilities {
  streaming?: boolean;
  pushNotifications?: boolean;
  extensions?: AgentExtension[];
  extendedAgentCard?: boolean;
}

/** A2A 4.4.5. `tags` must have at least one entry. */
export interface AgentSkill {
  id: string;
  name: string;
  description: string;
  tags: string[];
  examples?: string[];
  inputModes?: string[];
  outputModes?: string[];
}

/** A2A 4.4.2 */
interface AgentProvider {
  url: string;
  organization: string;
}

/**
 * A2A 4.4.1. Required arrays (supportedInterfaces, defaultInputModes,
 * defaultOutputModes, skills) must have at least one entry. Security fields
 * are left out: nothing is served over HTTP (design 6.2).
 */
export interface AgentCard {
  name: string;
  description: string;
  supportedInterfaces: AgentInterface[];
  provider?: AgentProvider;
  version: string;
  documentationUrl?: string;
  capabilities: AgentCapabilities;
  defaultInputModes: string[];
  defaultOutputModes: string[];
  skills: AgentSkill[];
  iconUrl?: string;
}

/** The binding Agent Cards name for the plugin's tools: A2A has no binding for them, so the card says what they speak. */
export const TOOLS_BINDING = 'AGENT_TEAMS_TOOLS';

/** Friendly state names the MCP tools accept and show; the store only holds TaskState. */
export type TaskStateName =
  | 'submitted' | 'working' | 'input-required' | 'auth-required'
  | 'completed' | 'failed' | 'canceled' | 'rejected';

export function toTaskState(name: TaskStateName): TaskState {
  return `TASK_STATE_${name.toUpperCase().replace('-', '_')}` as TaskState;
}

export function toTaskStateName(state: TaskState): TaskStateName {
  return state.slice('TASK_STATE_'.length).toLowerCase().replace('_', '-') as TaskStateName;
}

export const TASK_STATE_NAMES: readonly TaskStateName[] = TASK_STATES.map(toTaskStateName);

/** The text parts of a message, joined with newlines. */
export function messageText(message: Pick<Message, 'parts'> | undefined): string {
  return (message?.parts ?? []).filter(p => typeof p.text === 'string').map(p => p.text).join('\n');
}
