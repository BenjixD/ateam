import type { Team } from '../projects';

/** The member making a call, in `team`: ORCHESTRATOR_LABEL or a member label. Found from the calling agent, never from arguments. */
export interface Caller {
  team: Team;
  label: string;
  /** The Paseo agent behind the label. */
  agentId: string;
}
