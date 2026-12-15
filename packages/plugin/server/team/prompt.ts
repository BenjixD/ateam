// The text the plugin adds to a team member's system prompt: its place on the team, the charter's rules and its brief.
import { charterMemberOf, describeLinks, renderCharter, WORKERS_DONT_ORCHESTRATE } from '../projects';
import type { Team } from '../projects';
import { ORCHESTRATOR_LABEL } from '../shared';
import type { TeamMeta } from './meta';

export const APPROVE_TOOL = 'approve_team';
export const LAUNCH_TOOL = 'launch_member';

export interface PromptInput {
  meta: TeamMeta;
  /** Absent while the team is not recorded yet (the orchestrator's first open). */
  team?: Team;
  teamFile: string;
  templatesDir: string;
}

function orchestratorPrompt({ meta, team, teamFile, templatesDir }: PromptInput): string {
  const charter = team?.charter;
  return [
    `You are the orchestrator of the team "${meta.project}". The team file is ${teamFile}: read it for who is on the team and the charter.`,
    charter
      ? `The user approved the charter "${charter.template}" (in the team file). Keep the team within it, and tell the user before you change it.`
      : `The team has no approved charter yet. The templates are in ${templatesDir} (INDEX.md lists them; never edit them). Propose one to the user, say what you would change, and only after their yes call ${APPROVE_TOOL} with the template name.`,
    `Paseo's own agent tools (create_agent, send_agent_prompt, ...) are off for this team. Start a charter member with ${LAUNCH_TOOL} (provider, model and brief come from the charter), then give it work with task_send. Work reaches members only as tasks; each answers with task_update. Their changes arrive as prompts, or call task_wait. agent_card shows who is who.`,
    'The user watches your session and may type to you at any time; their instructions come first.',
  ].join('\n\n');
}

function memberPrompt({ meta, team, teamFile }: PromptInput): string {
  const charter = team?.charter;
  const planned = charterMemberOf(charter, meta.label);
  const role = planned?.role || team?.members.find(m => m.label === meta.label)?.role;
  return [
    `You are ${meta.label} on the team "${meta.project}"${role ? `: ${role}` : ''}. Read ${teamFile} first.`,
    ...(charter ? [renderCharter(charter).join('\n'), `You may message directly: ${describeLinks(charter, meta.label)}.`] : []),
    ...(planned?.context ? [`Your brief:\n${planned.context}`] : []),
    WORKERS_DONT_ORCHESTRATE,
    'Your work arrives as tasks, as a prompt starting "[task T-n from ...]". Do it, then answer with task_update (taskId, state "completed", message = the result), not in the conversation. If you need an answer first, task_update with state "input-required" and the question, then end your turn.',
  ].join('\n\n');
}

export function buildTeamPrompt(input: PromptInput): string {
  return input.meta.label === ORCHESTRATOR_LABEL ? orchestratorPrompt(input) : memberPrompt(input);
}
