// project_update: the orchestrator reads and changes the project behind the team's work (context, goals, outcomes; PROJECT.md).
// The user and the orchestrator may change it, so no yes is asked for (unlike the charter, amend_team).
import { defineAgentTool } from '@getpaseo/plugin/server';
import { z } from 'zod';
import { applyProjectUpdate, emptyProject, renderProjectFile } from '../projects';
import { failed, Identity, orchestratorCaller } from './identity';
import { PROJECT_TOOL } from './prompt';
import type { TeamStore } from './store';

export function projectUpdateTool(store: TeamStore, identity: Identity = new Identity({ store }), now: () => Date = () => new Date()) {
  return defineAgentTool({
    name: PROJECT_TOOL,
    title: 'Update the project',
    description: 'Orchestrator only. The project behind the team\'s work, in PROJECT.md: its context (the full background, and what was done before), its goals and the outcomes it expects. Record them from the user\'s request before launching members, and keep them current when the user changes them or the work shows they should change. With no input it only reads. context replaces the context (empty clears it); add takes [{kind: goal|outcome, text}]; change takes [{id, text}] (G1, O2); remove takes ids. No yes from the user is needed.',
    input: z.object({
      context: z.string().optional().describe('The whole context, replacing the old one; an empty string clears it'),
      add: z.array(z.object({ kind: z.enum(['goal', 'outcome']), text: z.string().min(1).describe('One line') })).optional(),
      change: z.array(z.object({ id: z.string().min(1).describe('G1, O2, ...'), text: z.string().min(1) })).optional(),
      remove: z.array(z.string().min(1)).optional().describe('Ids of goals or outcomes to drop'),
      why: z.string().optional().describe('Why, in a few words: recorded with the change'),
    }),
    execute: async (input, context) => {
      const caller = await orchestratorCaller(identity, PROJECT_TOOL, context);
      if (failed(caller)) return caller;
      const { team } = caller;
      let did: string[] = [];
      let error: string | undefined;
      const saved = store.update(team.id, current => {
        const copy = structuredClone(current.project ?? emptyProject());
        try {
          did = applyProjectUpdate(copy, input, now().toISOString());
        } catch (thrown) {
          error = (thrown as Error).message;
          return;
        }
        if (did.length) current.project = copy;
      });
      if (error) return { isError: true, text: `Not changed: ${error}` };
      if (!saved) return { isError: true, text: `Team ${team.name} is not recorded.` };
      return { text: `${did.length ? `Project updated: ${did.join(', ')}. ` : ''}${store.projectFilePath(team.id)}:\n\n${renderProjectFile(saved)}` };
    },
  });
}
