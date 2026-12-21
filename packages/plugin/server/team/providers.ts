// Team members run on "team providers": copies of the built-in providers whose Paseo policy leaves out Paseo's own
// orchestration tools. The policy is per provider id (not per agent, and not per workspace), so this is how the tools
// are taken from team members only while every other agent on the daemon keeps them (spike S10).
import type { PaseoApi } from '@getpaseo/client';

/** The providers a team member can run on. */
const TEAM_BASES = ['opencode', 'claude', 'codex'] as const;
export type TeamBase = (typeof TEAM_BASES)[number];

const TEAM_SUFFIX = '-team';

/**
 * Paseo 0.20.3's `orchestration` tool group (`BUILTIN_TOOL_METADATA` in the server): the tools that start, message and
 * inspect agents, workspaces and terminals. A provider policy can only name tools one by one (`enabled: false` would also
 * remove the plugin's tools), so a Paseo release that adds a tool to the group needs it added here.
 */
export const ORCHESTRATION_TOOLS: readonly string[] = [
  'list_hosts', 'create_workspace', 'list_workspaces', 'inspect_workspace', 'archive_workspace', 'rename_workspace', 'update_workspace',
  'create_agent', 'send_agent_prompt', 'get_agent_status', 'get_agent_activity', 'list_agents', 'cancel_agent', 'archive_agent', 'kill_agent',
  'update_agent', 'set_agent_mode', 'list_pending_permissions', 'respond_to_permission',
  'list_providers', 'list_models', 'list_profiles', 'inspect_provider',
  'list_workspace_scripts', 'start_workspace_script', 'stop_workspace_script',
  'list_terminals', 'create_terminal', 'kill_terminal', 'capture_terminal', 'send_terminal_keys',
];

export const teamProviderId = (base: TeamBase) => `${base}${TEAM_SUFFIX}`;

/** A provider string that names its model (`opencode/anthropic/claude-sonnet-5-5`, `claude/claude-sonnet-4-6`). A bare `codex` does not: a launcher would pick one. */
export const exactProvider = (provider: unknown): provider is string => typeof provider === 'string' && /^[^/\s]+\/[^/\s]\S*$/.test(provider.trim());

/** `opencode`, `opencode-team` and `opencode/anthropic/claude-opus-5-5` are all opencode; anything else is returned as it is. */
export function baseProvider(provider: string): string {
  const head = provider.split('/')[0];
  return head.endsWith(TEAM_SUFFIX) ? head.slice(0, -TEAM_SUFFIX.length) : head;
}

export const isOpencode = (provider: string) => baseProvider(provider) === 'opencode';

/**
 * The team provider for an agent's provider, keeping a model written after it (`opencode/anthropic/x` becomes
 * `opencode-team/anthropic/x`). Undefined for a provider that has no team provider (a custom profile): those members
 * keep Paseo's tools.
 */
export function toTeamProvider(provider: string): string | undefined {
  const [head, ...model] = provider.split('/');
  const base = head.endsWith(TEAM_SUFFIX) ? head.slice(0, -TEAM_SUFFIX.length) : head;
  if (!(TEAM_BASES as readonly string[]).includes(base)) return undefined;
  return [teamProviderId(base as TeamBase), ...model].join('/');
}

/** The provider entries for Paseo's `config.providers`. */
export function teamProviderProfiles() {
  return Object.fromEntries(TEAM_BASES.map(base => [
    teamProviderId(base),
    { extends: base, label: `${base} (team)`, paseoTools: { disabledTools: [...ORCHESTRATION_TOOLS] } },
  ]));
}

const sameTools = (a: unknown, b: readonly string[]) => Array.isArray(a) && a.length === b.length && b.every(tool => a.includes(tool));

/** Adds the team providers to the daemon's config when they are missing or out of date, and only then. */
export async function ensureTeamProviders(paseo: PaseoApi): Promise<boolean> {
  const current = ((await paseo.config.get()).config.providers ?? {}) as Record<string, { extends?: string; paseoTools?: { disabledTools?: string[]; enabled?: boolean } }>;
  const stale = TEAM_BASES.filter(base => {
    const entry = current[teamProviderId(base)];
    return entry?.extends !== base || entry.paseoTools?.enabled === false || !sameTools(entry.paseoTools?.disabledTools, ORCHESTRATION_TOOLS);
  });
  if (stale.length === 0) return false;
  const profiles = teamProviderProfiles();
  await paseo.config.patch({ providers: Object.fromEntries(stale.map(base => [teamProviderId(base), profiles[teamProviderId(base)]])) });
  return true;
}
