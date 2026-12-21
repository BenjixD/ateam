// Makes a team member's provider raise the requests the permission policy needs (design 6.3). The policy can only allow, deny
// or leave a request that exists, and a provider raises none for what its own settings let through (opencode asks for no
// MCP tool, Codex asks for nothing inside its sandbox). So each member's session is given its settings when it is created:
// per session, never in the user's own opencode, Claude or Codex configuration, and never for an agent outside a team.
//
// A setting this cannot apply is an error, so that the member is not started: a member that could post to Slack without
// the plugin ever seeing the request must not run.
import { realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AgentSessionConfig } from '@getpaseo/protocol/agent-types';
import type { ApprovalMode } from '../model/types';
import { TEAM_TOOLS, type PolicyProvider } from './policy';

type Options = Record<string, unknown>;

/** Claude modes under which every request still reaches the plugin; `acceptEdits` only while edits need not go to the user. */
const CLAUDE_MODES = ['default', 'plan'];
const CLAUDE_ACCEPT_EDITS = 'acceptEdits';

/**
 * What a provider needs so that the policy sees the requests it decides on. `strict` is for a member of an `everywhere`
 * team and for the orchestrator (whose approval mode is not known when it starts): the provider must also ask for what it
 * would run on its own, so that the user can be asked.
 */
export function approvalSetup(provider: PolicyProvider, config: Pick<AgentSessionConfig, 'modeId' | 'providerOptions'>, strict: boolean, own?: OwnSurfaces): { modeId?: string; providerOptions: Options } {
  const options = { ...(config.providerOptions as Options | undefined) };
  switch (provider) {
    case 'opencode':
      // `ask` for everything (the plugin allows what is not its business) is the only way to see MCP tools: opencode's
      // permission settings cannot name them. `auto_accept` would answer the requests before the plugin does.
      return { modeId: config.modeId, providerOptions: { ...options, permission: strict || !own ? 'ask' : opencodePermission(own), auto_accept: false } };
    case 'claude': {
      const mode = config.modeId ?? 'default';
      if (!CLAUDE_MODES.includes(mode) && !(mode === CLAUDE_ACCEPT_EDITS && !strict)) {
        throw new Error(`Claude mode "${mode}" is refused on a team: it answers requests itself, so the permission policy would not see them (use ${CLAUDE_MODES.join(' or ')}${strict ? '' : `, or ${CLAUDE_ACCEPT_EDITS}`}).`);
      }
      const settings = { ...(options.settings as { permissions?: Options } | undefined) };
      const permissions = { ...(settings.permissions as { ask?: string[] } | undefined) };
      // The user's own allow rules would otherwise let these through without a request. Ask wins over allow.
      permissions.ask = [...new Set([...(permissions.ask ?? []), 'mcp__*', 'Bash(gh *)', 'Bash(*gh pr comment*)'])];
      const allowed = (options.allowedTools as string[] | undefined)?.filter(tool => !tool.startsWith('mcp__') && !tool.startsWith('Bash'));
      const sandbox = options.sandbox ? { ...(options.sandbox as Options), autoAllowBashIfSandboxed: false } : undefined;
      return {
        modeId: mode,
        providerOptions: { ...options, settings: { ...settings, permissions }, ...(allowed ? { allowedTools: allowed } : {}), ...(sandbox ? { sandbox } : {}) },
      };
    }
    case 'codex': {
      const mode = config.modeId ?? 'auto';
      if (mode !== 'auto') throw new Error(`Codex mode "${mode}" is refused on a team: it runs or approves commands without asking, so the permission policy would not see them (use auto).`);
      if (options.approval_policy === 'never') throw new Error('Codex approval_policy "never" is refused on a team: Codex would never ask, so the permission policy would not see its requests.');
      if (options.sandbox_mode === 'danger-full-access') throw new Error('Codex sandbox_mode "danger-full-access" is refused on a team: nothing would be asked, so the permission policy would not see it.');
      // In its workspace-write sandbox Codex runs commands without asking; a read-only one asks for every write.
      return { modeId: mode, providerOptions: strict ? { ...options, sandbox_mode: 'read-only' } : options };
    }
  }
}

/** What the team itself owns, and so never needs to ask about: where a member works and what it shares with the team. */
export interface OwnSurfaces {
  /** Directories (never their parents): the member's own worktree, the team folder, the OpenCode temp dir for review checkouts. */
  directories: readonly string[];
}

/** A directory under both of its spellings where they differ (macOS has `/var` and `/private/var`). */
export function withRealPath(path: string): string[] {
  try {
    const real = realpathSync(path);
    return real === path ? [path] : [path, real];
  } catch {
    return [path];
  }
}

/** The directories a member owns: its worktree, its team's folder and the OpenCode temp dir (where a reviewer checks a pull request out). */
export function ownDirectories(teamFolder: string, worktree?: string, tmp: string = tmpdir()): string[] {
  return [...new Set([...(worktree ? withRealPath(worktree) : []), ...withRealPath(teamFolder), ...withRealPath(join(tmp, 'opencode'))])];
}

/**
 * opencode's session rules for a member whose approval is not `everywhere`: everything still asks (so the policy sees it, as above), except
 * the team's own tools and the directory gate (`external_directory`) for the directories the team owns. A rule that is later wins, so the
 * allows come after the `*` ask. This is only the gate on where a tool may reach: a shell command, an edit or a read there is still its own
 * request and still goes to the policy; a post to Slack, Jira or GitHub is not in it. Without these rules a request raised while the plugin
 * is stopped (a reload) has no one to answer it but the user.
 */
function opencodePermission(own: OwnSurfaces): Record<string, unknown> {
  const gate = Object.fromEntries(own.directories.flatMap(dir => [[dir, 'allow'], [`${dir}/*`, 'allow']]));
  return {
    '*': 'ask',
    ...Object.fromEntries([...TEAM_TOOLS].sort().map(tool => [`paseo_${tool}`, 'allow'])),
    ...(own.directories.length ? { external_directory: gate } : {}),
  };
}

/** Whether a member needs the strict setup: the orchestrator always (see above), the others when the team's mode is `everywhere`. */
export const needsStrictSetup = (isOrchestrator: boolean, approval: ApprovalMode | undefined) => isOrchestrator || approval === 'everywhere';
