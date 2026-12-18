// Importing an opencode session into Paseo, for adopt, attach and rehome. Paseo keeps the record of an archived import (`team end`
// archives the orchestrator's agent) with the folder it was imported from, and refuses to import the same session from another folder
// ("Provider session cwd does not match import cwd"). That record is ours (the adopt provider, our team label) and only a leftover, so
// it is removed and the import made again; a record that is not ours is never touched.
import { safeMessage } from '../shared';
import { ADOPT_PROVIDER, type AdoptPaseo, type AgentInfo } from './paseo';
import { LABEL_TEAM } from './state';

const CWD_MISMATCH = /cwd does not match/i;

export const isCwdMismatch = (error: unknown): boolean => CWD_MISMATCH.test((error as Error)?.message ?? '');

/** An archived agent that the adoption flow itself made. */
export const isOurArchivedImport = (agent: AgentInfo | undefined): agent is AgentInfo =>
  Boolean(agent && agent.archived && agent.provider === ADOPT_PROVIDER && typeof agent.labels[LABEL_TEAM] === 'string');

export interface ImportInput { sessionId: string; cwd: string; labels: Record<string, string> }

/** `importSession`, and when an archived import of ours blocks it because it was made in another folder: that record is deleted and the import repeated once. */
export async function importSessionHere(paseo: AdoptPaseo, input: ImportInput, log?: (message: string) => void): Promise<AgentInfo> {
  try {
    return await paseo.importSession(input);
  } catch (error) {
    if (!isCwdMismatch(error)) throw error;
    const blocking = await paseo.findBySession(input.sessionId).catch(() => undefined);
    if (!isOurArchivedImport(blocking)) throw error;
    log?.(`removing the archived import ${blocking.id} (made in ${blocking.cwd}) that blocks importing ${input.sessionId} in ${input.cwd}`);
    try {
      await paseo.deleteAgent(blocking.id);
    } catch (deleteError) {
      throw new Error(`${safeMessage(error)}; the archived import ${blocking.id} made in ${blocking.cwd} blocks it and could not be removed (${safeMessage(deleteError)}). Remove it with \`paseo delete ${blocking.id}\` (the opencode session is not touched).`);
    }
    return await paseo.importSession(input);
  }
}
