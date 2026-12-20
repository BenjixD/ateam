// `team start`: a Paseo workspace for the team, and its orchestrator. Runs against any Paseo client (the plugin's or the SDK's).
// The plugin's hooks do the rest: they move the orchestrator onto the team provider (no Paseo agent tools), record the team. No pane opens: the user asks for one with `agent-teams team pane <team> orchestrator`.
import type { PaseoApi } from '@getpaseo/client';
import { ORCHESTRATOR_LABEL } from '../shared';
import { modelRefusal, type AllowedModels } from '../models';
import { findTemplate, templatesDir } from '../teams/templates';
import { teamMetaValue } from './meta';
import { agentName, orchestratorSummary } from './names';

export type OrchestratorProvider = 'opencode' | 'claude' | 'codex';

export interface StartTeamInput {
  /** The team's directory (its project folder); the workspace is made on it. */
  directory: string;
  /** The team name; also the team id (slugified) and the pane group. */
  name: string;
  /** A template name for the orchestrator to propose to the user. */
  template?: string;
  /** What the user asked for, passed on by the session that suggested the team (design D9): the orchestrator's first prompt carries it. */
  task?: string;
  /** Extra MCP servers for the orchestrator (the routing eval's iterm-mcp stand-in). */
  mcpServers?: Record<string, { type: 'stdio'; command: string; args?: string[]; env?: Record<string, string> }>;
  /** Replaces the first prompt: for unattended runs (the eval), where nobody answers the orchestrator's request for approval. */
  prompt?: string;
  /**
   * Nobody is there to say yes to the team (the eval): `approve_team` does not ask the user. Without it the orchestrator can
   * only approve a team after the user said yes to it in the conversation (design 6.3).
   */
  unattended?: boolean;
  /** Default `opencode`, the provider with a pane; `claude` and `codex` start a pane-less orchestrator. */
  provider?: OrchestratorProvider;
  /** Absent: for opencode the template's `orchestrator-model`, else `anthropic/claude-opus-5-5`; for other providers their own default. */
  model?: string;
  /** Where `template` is looked up for its `orchestrator-model`. Default: the user's templates folder, then the built-in ones. */
  templatesDir?: string;
  /** The user's allowed-models list (G9): an opencode orchestrator on a model off it is not started. Absent: any model. */
  allowedModels?: AllowedModels;
  /** Absent: for opencode `orchestrator`. */
  mode?: string;
  /** Absent: for opencode `medium`. */
  thinking?: string;
}

export interface StartedTeam {
  name: string;
  workspaceId: string;
  agentId: string;
  provider: string;
}

const OPENCODE_ORCHESTRATOR = { model: 'anthropic/claude-opus-5-5', mode: 'orchestrator', thinking: 'medium' } as const;

/** What the orchestrator is first told: nothing, or the user's request and/or the template to propose. */
export function firstPrompt(template: string | undefined, task?: string): string | undefined {
  const request = task?.trim();
  if (!template && !request) return undefined;
  const propose = template
    ? `The user started this team with the template "${template}". Read it as your instructions describe (INDEX.md, then \`agent-teams templates show\`), if the request names the team (the template as an instruction, or roles, counts and models), call approve_team at once and launch; else tell the user in a few lines who is on it and what you would change for this project, and ask for their approval, and call approve_team with the template name after their yes.`
    : 'Pick the template that fits from the INDEX.md in your instructions (`agent-teams templates show <name>` prints one), if the request names the team (a template as an instruction, or roles, counts and models), call approve_team at once and launch; else tell the user in a few lines who would be on the team and what you would change, ask for their approval, and call approve_team with the template name after their yes. approve_team tells you when it needs the yes.';
  return [request ? `The user's request, passed on by the session that started this team:\n\n${request}` : undefined, propose].filter(Boolean).join('\n\n');
}

/** The `orchestrator-model` of the template named `name`; none when it has none or cannot be read (the orchestrator will say so). */
function templateOrchestratorModel(name: string | undefined, dir: string | undefined): string | undefined {
  if (!name) return undefined;
  try {
    return findTemplate(name, dir ?? templatesDir()).template.orchestratorModel;
  } catch {
    return undefined;
  }
}

export function orchestratorConfig(input: StartTeamInput) {
  const provider = input.provider ?? 'opencode';
  const defaults = provider === 'opencode' ? OPENCODE_ORCHESTRATOR : undefined;
  const model = input.model ?? (provider === 'opencode' ? templateOrchestratorModel(input.template, input.templatesDir) : undefined) ?? defaults?.model;
  const mode = input.mode ?? defaults?.mode;
  const thinking = input.thinking ?? defaults?.thinking;
  return {
    provider: model ? `${provider}/${model}` : provider,
    ...(mode ? { modeId: mode } : {}),
    ...(thinking ? { thinkingOptionId: thinking } : {}),
    ...(input.mcpServers ? { mcpServers: input.mcpServers } : {}),
  };
}

export async function startTeam(paseo: PaseoApi, input: StartTeamInput): Promise<StartedTeam> {
  const config = orchestratorConfig(input);
  if (input.allowedModels && config.provider.startsWith('opencode/')) {
    const refused = modelRefusal(config.provider.slice('opencode/'.length), input.allowedModels, 'the orchestrator');
    if (refused) throw new Error(`Not started: ${refused}`);
  }
  const prompt = input.prompt ?? firstPrompt(input.template, input.task);

  const workspace = await paseo.workspaces.create({ source: { kind: 'directory', path: input.directory }, title: input.name });
  await workspace.setMetadata({ team: { id: input.name } });
  const agent = await workspace.agents.create({
    config,
    title: agentName(ORCHESTRATOR_LABEL, orchestratorSummary(input.name, input.task)),
    metadata: { team: teamMetaValue({ teamId: input.name, label: ORCHESTRATOR_LABEL, ...(input.unattended ? { unattended: true } : {}) }) },
    ...(prompt ? { prompt } : {}),
  });
  return { name: input.name, workspaceId: workspace.id, agentId: agent.id, provider: config.provider };
}
