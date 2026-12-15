// `team start`: a Paseo workspace for the team, and its orchestrator. Runs against any Paseo client (the plugin's or the SDK's).
// The plugin's hooks do the rest: they move the orchestrator onto the team provider (no Paseo agent tools), record the team and open its pane.
import type { PaseoApi } from '@getpaseo/client';
import { ORCHESTRATOR_LABEL } from '../shared';
import { teamMetaValue } from './meta';

export type OrchestratorProvider = 'opencode' | 'claude' | 'codex';

export interface StartTeamInput {
  /** The project's directory; the workspace is made on it. */
  directory: string;
  /** The project name; also the team id (slugified) and the pane group. */
  project: string;
  /** A template name for the orchestrator to propose to the user. */
  template?: string;
  /** Replaces the first prompt: for unattended runs (the eval), where nobody answers the orchestrator's request for approval. */
  prompt?: string;
  /**
   * Nobody is there to say yes to the team (the eval): `approve_team` does not ask the user. Without it the orchestrator can
   * only approve a team after the user said yes to it in the conversation (design 6.3).
   */
  unattended?: boolean;
  /** Default `opencode`, the provider with a pane; `claude` and `codex` start a pane-less orchestrator. */
  provider?: OrchestratorProvider;
  /** Absent: for opencode `anthropic/claude-opus-5-5`, else the provider's own default. */
  model?: string;
  /** Absent: for opencode `orchestrator`. */
  mode?: string;
  /** Absent: for opencode `medium`. */
  thinking?: string;
}

export interface StartedTeam {
  project: string;
  workspaceId: string;
  agentId: string;
  provider: string;
}

export const OPENCODE_ORCHESTRATOR = { model: 'anthropic/claude-opus-5-5', mode: 'orchestrator', thinking: 'medium' } as const;

/** What the orchestrator is first told: nothing, or to propose the template the user named. */
export function firstPrompt(template: string | undefined): string | undefined {
  if (!template) return undefined;
  return `The user started this team with the template "${template}". Read it in the templates folder from your instructions, tell the user in a few lines who is on it and what you would change for this project, and ask for their approval. Only after their yes, call approve_team with the template name.`;
}

export function orchestratorConfig(input: StartTeamInput) {
  const provider = input.provider ?? 'opencode';
  const defaults = provider === 'opencode' ? OPENCODE_ORCHESTRATOR : undefined;
  const model = input.model ?? defaults?.model;
  const mode = input.mode ?? defaults?.mode;
  const thinking = input.thinking ?? defaults?.thinking;
  return {
    provider: model ? `${provider}/${model}` : provider,
    ...(mode ? { modeId: mode } : {}),
    ...(thinking ? { thinkingOptionId: thinking } : {}),
  };
}

export async function startTeam(paseo: PaseoApi, input: StartTeamInput): Promise<StartedTeam> {
  const config = orchestratorConfig(input);

  const workspace = await paseo.workspaces.create({ source: { kind: 'directory', path: input.directory }, title: input.project });
  await workspace.setMetadata({ team: { project: input.project } });
  const agent = await workspace.agents.create({
    config,
    title: ORCHESTRATOR_LABEL,
    metadata: { team: teamMetaValue({ project: input.project, label: ORCHESTRATOR_LABEL, ...(input.unattended ? { unattended: true } : {}) }) },
    ...((input.prompt ?? firstPrompt(input.template)) ? { prompt: input.prompt ?? firstPrompt(input.template) } : {}),
  });
  return { project: input.project, workspaceId: workspace.id, agentId: agent.id, provider: config.provider };
}
