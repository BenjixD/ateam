// The tools the plugin gives the orchestrator.
import { defineAgentTool } from '@getpaseo/plugin/server';
import { z } from 'zod';
import { ORCHESTRATOR_LABEL } from '../shared';
import { buildCharter, markCharterMember } from '../teams';
import { basename } from 'node:path';
import { loadTemplate } from '../teams/templates';
import { confirmedByUser } from './confirm';
import { readTeamMeta } from './meta';
import { APPROVE_TOOL } from './prompt';
import type { TeamStore } from './store';

/**
 * The user's yes to a template, recorded: the template becomes the team's charter (every member `planned`, members
 * already on the team `active`), and TEAM.md is rewritten. Only the orchestrator may call it, once per team.
 */
export function approveTeamTool(store: TeamStore, templatesDir: () => Promise<string>, now: () => Date = () => new Date()) {
  return defineAgentTool({
    name: APPROVE_TOOL,
    title: 'Approve the team',
    description: 'Record the team the user approved: a template name from the templates folder, or the path of your adapted copy of one. Put the proposal to the user in the conversation first (name the template in it), end your turn, and call this after their yes: it checks that the user said yes and refuses otherwise.',
    input: z.object({ template: z.string().min(1).describe('A template name (feature-team), or the path of a draft file') }),
    execute: async ({ template }, { agent, paseo }) => {
      const meta = readTeamMeta(agent.metadata);
      if (!meta || meta.label !== ORCHESTRATOR_LABEL) return { isError: true, text: `Only the orchestrator can call ${APPROVE_TOOL}.` };
      const id = store.idOf(meta.project);
      const team = store.get(id);
      if (!team) return { isError: true, text: `Team ${meta.project} is not recorded yet; try again in a moment.` };
      if (team.charter) return { isError: true, text: `Team ${meta.project} already has the charter "${team.charter.template}". Changing it needs the user's yes and is not supported yet.` };
      try {
        const loaded = loadTemplate(template, await templatesDir());
        if (!meta.unattended) {
          const names = [...new Set([loaded.template.name, basename(template).replace(/\.md$/i, ''), template])];
          const confirmation = await confirmedByUser(paseo, agent.id, names);
          if (!confirmation.ok) return { isError: true, text: `Not approved: ${confirmation.reason}` };
        }
        const charter = buildCharter(loaded.template, loaded.base, now().toISOString());
        store.update(id, current => {
          current.charter = charter;
          for (const member of current.members) {
            if (member.label !== ORCHESTRATOR_LABEL) markCharterMember(charter, member.label, 'active', undefined, member);
          }
        });
        const members = charter.members.map(member => `${member.id} (${member.state})`).join(', ');
        return { text: `Charter "${charter.template}" approved with ${charter.members.length} members: ${members}. TEAM.md: ${store.teamFilePath(id)}.` };
      } catch (error) {
        return { isError: true, text: (error as Error).message };
      }
    },
  });
}
