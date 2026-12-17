// What the plugin writes into Paseo's `metadata` so a member can be found from Paseo alone (design 6.1).
import type { JsonValue } from '@getpaseo/protocol/agent-types';

type Metadata = Readonly<Record<string, JsonValue>> | null | undefined;

/**
 * Agent `metadata.team`: `{ id, label, ... }`. Agents and workspaces from before the rename carry `project` instead of `id` (the
 * team id, or for a team started before ids the team's name, whose slug is its id); both are read.
 */
export interface TeamMeta {
  /** The team id (`TeamStore.idOf` also takes an older team's name). Also the pane group. */
  teamId: string;
  /** The member's label (`orchestrator`, `coder-1`). */
  label: string;
  /** The iTerm pane showing it; opencode members only. */
  paneSessionId?: string;
  /** Set by `team start --unattended`, for the orchestrator only: no user is there to say yes to `approve_team` (the eval). */
  unattended?: boolean;
}

const isRecord = (value: unknown): value is Record<string, JsonValue> => typeof value === 'object' && value !== null && !Array.isArray(value);

/** The team id in a `metadata.team`: `id`, else `project`, its old name. */
const idOf = (team: Record<string, JsonValue>): string | undefined =>
  typeof team.id === 'string' && team.id ? team.id : typeof team.project === 'string' && team.project ? team.project : undefined;

/** The agent's `metadata.team`, or undefined when it is not a team member. */
export function readTeamMeta(metadata: Metadata): TeamMeta | undefined {
  const team = metadata?.team;
  const teamId = isRecord(team) ? idOf(team) : undefined;
  if (!isRecord(team) || !teamId || typeof team.label !== 'string' || !team.label) return undefined;
  return {
    teamId,
    label: team.label,
    ...(typeof team.paneSessionId === 'string' && team.paneSessionId ? { paneSessionId: team.paneSessionId } : {}),
    ...(team.unattended === true ? { unattended: true } : {}),
  };
}

export function teamMetaValue(meta: TeamMeta): Record<string, JsonValue> {
  return { id: meta.teamId, label: meta.label, ...(meta.paneSessionId ? { paneSessionId: meta.paneSessionId } : {}), ...(meta.unattended ? { unattended: true } : {}) };
}

/** A workspace's `metadata.team`, written by `team start`: the team the workspace belongs to. */
export function readWorkspaceTeam(metadata: Metadata): string | undefined {
  const team = metadata?.team;
  return isRecord(team) ? idOf(team) : undefined;
}
