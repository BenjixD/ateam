// Importing an opencode session into Paseo, for adopt, attach and rehome. Paseo keeps the record of an archived import (`team end`
// archives the orchestrator's agent) with the folder it was imported from, and refuses to import the same session from another folder
// ("Provider session cwd does not match import cwd"). When that record is provably ours (see ownsImport) and only a leftover, it is removed
// and the import made again; any other record is never touched.
import { ORCHESTRATOR_LABEL, safeMessage } from '../shared';
import { ADOPT_PROVIDER, type AdoptPaseo, type AgentInfo } from './paseo';
import { LABEL_TEAM } from './state';
import type { TeamStore } from '../team/store';

const CWD_MISMATCH = /cwd does not match/i;

export const isCwdMismatch = (error: unknown): boolean => CWD_MISMATCH.test((error as Error)?.message ?? '');

/** An archived agent of the adopt provider that carries a team label: only a candidate, because labels are a hint and anyone can set them (state.ts). */
export const isOurArchivedImport = (agent: AgentInfo | undefined): agent is AgentInfo =>
  Boolean(agent && agent.archived && agent.provider === ADOPT_PROVIDER && typeof agent.labels[LABEL_TEAM] === 'string');

/**
 * Whether the persisted teams prove the agent is ours: a team.json names this very agent as the orchestrator of this very session (and
 * as its roster's orchestrator), and the agent's team label says that team. The record that deletion is allowed from is team.json, not
 * the provider or the label alone.
 */
export const ownsImport = (store: TeamStore, sessionId: string) => (agent: AgentInfo): boolean =>
  isOurArchivedImport(agent) &&
  store.list().some(team =>
    team.id === agent.labels[LABEL_TEAM] &&
    team.orchestrator?.agentId === agent.id &&
    team.orchestrator.sessionId === sessionId &&
    team.members.some(member => member.agentId === agent.id && member.label === ORCHESTRATOR_LABEL),
  );

export interface ImportInput { sessionId: string; cwd: string; labels: Record<string, string> }

/** `importSession`, and when an archived import that `owns` says is ours blocks it because it was made in another folder: that record is deleted and the import repeated once. */
export async function importSessionHere(paseo: AdoptPaseo, input: ImportInput, owns: (agent: AgentInfo) => boolean, log?: (message: string) => void): Promise<AgentInfo> {
  try {
    return await paseo.importSession(input);
  } catch (error) {
    if (!isCwdMismatch(error)) throw error;
    const blocking = await paseo.findBySession(input.sessionId).catch(() => undefined);
    if (!blocking || !owns(blocking)) throw error;
    log?.(`removing the archived import ${blocking.id} (made in ${blocking.cwd}) that blocks importing ${input.sessionId} in ${input.cwd}`);
    try {
      await paseo.deleteAgent(blocking.id);
    } catch (deleteError) {
      throw new Error(`${safeMessage(error)}; the archived import ${blocking.id} made in ${blocking.cwd} blocks it and could not be removed (${safeMessage(deleteError)}). Remove it with \`paseo delete ${blocking.id}\` (the opencode session is not touched).`);
    }
    return await paseo.importSession(input);
  }
}
