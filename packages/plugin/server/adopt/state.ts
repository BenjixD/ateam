// What adopt keeps for a team besides team.json: the request it was started with, and the identity the Paseo agent carries.
import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Team } from '../model';
import { ORCHESTRATOR_LABEL, writeFileAtomic } from '../shared';
import { teamMetaValue } from '../team/meta';
import type { TeamStore } from '../team/store';

/** team.json with its `orchestrator` (the identity type is the store's: projects/types.ts). Kept as a name for the callers. */
export type AdoptedTeam = Team;

/** What the user asked for in the session that ran `team adopt`; kept until the first prompt reached the orchestrator. */
export interface AdoptRequest {
  sessionId: string;
  directory: string;
  template?: string;
  task?: string;
  name?: string;
  createdAt: string;
  promptSentAt?: string;
  /** Sent verbatim as the first prompt instead of the one built from `template` and `task` (`team takeover`: the hand-over). */
  prompt?: string;
  /** The session `prompt` was written for (a takeover's hand-over): only that session's activation sends it, so a losing takeover's text never reaches the winner. */
  promptFor?: string;
  /** Single use: random, written (mode 0600) before the import and put on the import's labels. Only an agent that carries it is taken as this adoption's own; removed when team.json is committed. */
  nonce?: string;
}

export const LABEL_TEAM = 'agent-teams.team';
const LABEL_ROLE = 'agent-teams.role';
export const LABEL_NONCE = 'agent-teams.nonce';

/** The labels the import carries: a hint for people reading `paseo ls`, never an authority (the team.json record is). */
export const adoptLabels = (teamId: string, nonce?: string): Record<string, string> => ({ [LABEL_TEAM]: teamId, [LABEL_ROLE]: ORCHESTRATOR_LABEL, ...(nonce ? { [LABEL_NONCE]: nonce } : {}) });

export const adoptMetadata = (teamId: string) => ({ team: teamMetaValue({ teamId, label: ORCHESTRATOR_LABEL }) });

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
  writeFileAtomic(requestFile(store, id), JSON.stringify(request, null, 2) + '\n', { mode: 0o600 });
}

export const teamOf = (store: TeamStore, id: string): AdoptedTeam | undefined => {
  const exact = store.get(id) as AdoptedTeam | undefined;
  if (exact || id.length < 6) return exact;
  // The id as `agent-teams` prints it shortened: a prefix that names one team.
  const hits = store.list().filter(team => team.id.startsWith(id));
  return hits.length === 1 ? (hits[0] as AdoptedTeam) : undefined;
};

/** The teams that have an orchestrator and have not ended, one line each: what to choose from when a session has no team of its own. */
export function liveTeamsHint(store: TeamStore): string {
  const live = store.list().filter(team => team.orchestrator && !team.endedAt);
  if (!live.length) return '';
  return live.map(team => `  ${team.id.slice(0, 8)} "${team.name}": session ${team.orchestrator!.sessionId}, folder ${team.directory}`).join('\n');
}
