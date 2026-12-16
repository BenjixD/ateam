// The tools the plugin gives the orchestrator.
import { defineAgentTool } from '@getpaseo/plugin/server';
import { z } from 'zod';
import { ORCHESTRATOR_LABEL } from '../shared';
import { buildCharter, markCharterMember } from '../teams';
import { basename } from 'node:path';
import { loadTemplate } from '../teams/templates';
import { confirmedByUser } from './confirm';
import { readTeamMeta } from './meta';
import { failed, Identity, orchestratorCaller } from './identity';
import { APPROVE_TOOL } from './prompt';
import type { TeamStore } from './store';

/**
 * The user's yes to a template, recorded: the template becomes the team's charter (every member `planned`, members
 * already on the team `active`), and TEAM.md is rewritten. Only the orchestrator may call it, once per team.
 */
export function approveTeamTool(store: TeamStore, templatesDir: () => Promise<string>, now: () => Date = () => new Date(), identity: Identity = new Identity({ store })) {
  return defineAgentTool({
    name: APPROVE_TOOL,
    title: 'Approve the team',
    description: 'Record the team the user approved: a template name from the templates folder, or the path of your adapted copy of one. Put the proposal to the user in the conversation first (name the template in it), end your turn, and call this after their yes: it checks that the user said yes and refuses otherwise.',
    input: z.object({ template: z.string().min(1).describe('A template name (feature-team), or the path of a draft file') }),
    execute: async ({ template }, { agent, paseo }) => {
      const caller = await orchestratorCaller(identity, APPROVE_TOOL, { agent, paseo });
      if (failed(caller)) return caller;
      const { team } = caller;
      const id = team.id;
      if (team.charter) return { isError: true, text: `Team ${team.name} already has the charter "${team.charter.template}". Changing it needs the user's yes and is not supported yet.` };
      try {
        const loaded = loadTemplate(template, await templatesDir());
        // Only a spawned orchestrator can be unattended; an adopted one is the user's own session, and the user is always there.
        if (!(team.orchestrator === undefined && readTeamMeta(agent.metadata)?.unattended)) {
          const names = [...new Set([loaded.template.name, basename(template).replace(/\.md$/i, ''), template])];
          const { orchestrator } = team;
          const confirmation = await confirmedByUser(paseo, agent.id, names, orchestrator ? { seq: orchestrator.boundarySeq, at: orchestrator.adoptedAt } : undefined);
          if (!confirmation.ok) return { isError: true, text: `Not approved: ${confirmation.reason}` };
        }
        const charter = buildCharter(loaded.template, loaded.base, now().toISOString());
        // The yes was checked after an await: a second call that got here first has already approved a charter, and one yes approves one.
        let already: string | undefined;
        store.update(id, current => {
          if (current.charter) {
            already = current.charter.template;
            return;
          }
          current.charter = charter;
          for (const member of current.members) {
            if (member.label !== ORCHESTRATOR_LABEL) markCharterMember(charter, member.label, 'active', undefined, member);
          }
        });
        if (already) return { isError: true, text: `Team ${team.name} already has the charter "${already}".` };
        const members = charter.members.map(member => `${member.id} (${member.state})`).join(', ');
        return { text: `Charter "${charter.template}" approved with ${charter.members.length} members: ${members}. TEAM.md: ${store.teamFilePath(id)}.` };
      } catch (error) {
        return { isError: true, text: (error as Error).message };
      }
    },
  });
}
