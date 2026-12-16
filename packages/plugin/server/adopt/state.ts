// What adopt keeps for a team besides team.json: the request it was started with, and the identity the Paseo agent carries.
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Team } from '../projects';
import { ORCHESTRATOR_LABEL, writeFileAtomic } from '../shared';
import { teamMetaValue } from '../team/meta';
import type { TeamStore } from '../team/store';

/**
 * team.json's `orchestrator`: the one identity allowed to act as the orchestrator. Written here during adopt and attach;
 * the type and the resolver belong to the store package, which this mirrors until it lands.
 */
export interface OrchestratorRecord {
  sessionId: string;
  agentId: string;
  serverId: string;
  adoptedAt: string;
}

export type AdoptedTeam = Team & { orchestrator?: OrchestratorRecord };

/** What the user asked for in the session that ran `team adopt`; kept until the first prompt reached the orchestrator. */
export interface AdoptRequest {
  sessionId: string;
  directory: string;
  template?: string;
  task?: string;
  name?: string;
  createdAt: string;
  promptSentAt?: string;
}

export const LABEL_TEAM = 'agent-teams.team';
export const LABEL_ROLE = 'agent-teams.role';

/** The labels the import carries: a hint for people reading `paseo ls`, never an authority (the team.json record is). */
export const adoptLabels = (teamId: string): Record<string, string> => ({ [LABEL_TEAM]: teamId, [LABEL_ROLE]: ORCHESTRATOR_LABEL });

/** `metadata.team` of the adopted orchestrator: `project` is the team id. */
export const adoptMetadata = (teamId: string) => ({ team: teamMetaValue({ project: teamId, label: ORCHESTRATOR_LABEL }) });

const requestFile = (store: TeamStore, id: string) => join(store.folder(id), 'request.json');

export function readRequest(store: TeamStore, id: string): AdoptRequest | undefined {
  try {
    return JSON.parse(readFileSync(requestFile(store, id), 'utf8')) as AdoptRequest;
  } catch {
    return undefined;
  }
}

export function writeRequest(store: TeamStore, id: string, request: AdoptRequest): void {
  mkdirSync(store.folder(id), { recursive: true });
  writeFileAtomic(requestFile(store, id), JSON.stringify(request, null, 2) + '\n');
}

export const hasRequest = (store: TeamStore, id: string) => existsSync(requestFile(store, id));

export const teamOf = (store: TeamStore, id: string): AdoptedTeam | undefined => store.get(id) as AdoptedTeam | undefined;
