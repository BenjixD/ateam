import type { Task } from './types';

/**
 * The plugin's own fields on A2A tasks and messages. They live under `metadata[TEAM_EXTENSION_URI]`, so a plain A2A
 * client ignores them.
 */

/** The team extension (A2A 4.6): declared in every Agent Card, listed in `extensions` of every Message we write. */
export const TEAM_EXTENSION_URI = 'https://github.com/BenjixD/agent-teams/a2a/extensions/team/v1';

/** A member as Paseo knows it: always the pair (design 6.5). */
export interface MemberRef {
  serverId: string;
  agentId: string;
}

/**
 * Who the work behind a task is for. A task inherits it from the turn that sent it: a schedule, an event or a plugin restart at the
 * root of the chain makes it `autonomous` (nobody asked for it), a typed prompt makes it `asked`. The daily budget counts the former.
 */
export type TaskOrigin = 'autonomous' | 'asked';

/** What the plugin keeps in `task.metadata[TEAM_EXTENSION_URI]`. */
export interface TeamTaskMeta {
  /** The team id. Task files written before the rename carry it as `projectId`; {@link teamMeta} reads either. */
  teamId: string;
  /** Sender's member label ('orchestrator', 'p1', …). */
  from: string;
  /** Assignee's member label. */
  to: string;
  /** The Paseo agents behind the labels, when the task was created. */
  fromRef?: MemberRef;
  toRef?: MemberRef;
  /** ISO 8601 UTC. */
  createdAt: string;
  /** The root of the chain that made this task; absent: not known (counted as asked). */
  origin?: TaskOrigin;
}

/** What the plugin keeps in `message.metadata[TEAM_EXTENSION_URI]`. */
export interface TeamMessageMeta {
  /** Member label of the writer, or 'system' for the plugin's own notes. */
  from: string;
  /** When the message was written, ISO 8601 UTC. Absent on messages written before this was kept. */
  at?: string;
}

/** What the plugin keeps in `artifact.metadata[TEAM_EXTENSION_URI]`. */
export interface TeamArtifactMeta {
  /** When the artifact was attached, ISO 8601 UTC. Absent on artifacts attached before this was kept. */
  at?: string;
}

/** When a message or artifact was written, in ms; undefined when it was not recorded. */
export function writtenAt(item: { metadata?: Record<string, unknown> }): number | undefined {
  const at = Date.parse((item.metadata?.[TEAM_EXTENSION_URI] as { at?: string } | undefined)?.at ?? '');
  return Number.isNaN(at) ? undefined : at;
}

export function teamMeta(task: Task): TeamTaskMeta {
  const meta = task.metadata?.[TEAM_EXTENSION_URI] as (TeamTaskMeta & { projectId?: string }) | undefined;
  if (meta && meta.teamId === undefined && typeof meta.projectId === 'string') {
    const { projectId, ...rest } = meta;
    return { ...rest, teamId: projectId };
  }
  return meta as TeamTaskMeta;
}
