// What the plugin writes into Paseo's `metadata` so a member can be found from Paseo alone (design 6.1).
import type { JsonValue } from '@getpaseo/protocol/agent-types';

type Metadata = Readonly<Record<string, JsonValue>> | null | undefined;

/** Agent `metadata.team`. */
export interface TeamMeta {
  /** The project name; its slug is the team id and the pane group. */
  project: string;
  /** The member's label (`orchestrator`, `coder-1`). */
  label: string;
  /** The iTerm pane showing it; opencode members only. */
  paneSessionId?: string;
  /** Set by `team start --unattended`, for the orchestrator only: no user is there to say yes to `approve_team` (the eval). */
  unattended?: boolean;
}

const isRecord = (value: unknown): value is Record<string, JsonValue> => typeof value === 'object' && value !== null && !Array.isArray(value);

/** The agent's `metadata.team`, or undefined when it is not a team member. */
export function readTeamMeta(metadata: Metadata): TeamMeta | undefined {
  const team = metadata?.team;
  if (!isRecord(team) || typeof team.project !== 'string' || typeof team.label !== 'string' || !team.project || !team.label) return undefined;
  return {
    project: team.project,
    label: team.label,
    ...(typeof team.paneSessionId === 'string' && team.paneSessionId ? { paneSessionId: team.paneSessionId } : {}),
    ...(team.unattended === true ? { unattended: true } : {}),
  };
}

export function teamMetaValue(meta: TeamMeta): Record<string, JsonValue> {
  return { project: meta.project, label: meta.label, ...(meta.paneSessionId ? { paneSessionId: meta.paneSessionId } : {}), ...(meta.unattended ? { unattended: true } : {}) };
}

/** A workspace's `metadata.team`, written by `team start`: the project the workspace belongs to. */
export function readWorkspaceTeam(metadata: Metadata): string | undefined {
  const team = metadata?.team;
  return isRecord(team) && typeof team.project === 'string' && team.project ? team.project : undefined;
}
