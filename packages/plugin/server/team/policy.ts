// The approval policy (design 6.3): given one permission request of a team member, does the plugin allow it, deny it, or
// leave it to the user? A pure function over the team's approval mode, the member's role, its provider and what the request
// is, so the whole table is testable without Paseo. The hook (permissions.ts) applies the verdict.
import type { AgentPermissionRequest } from '@getpaseo/protocol/agent-types';
import { DEFAULT_EXTERNAL_TOOLS, grantedServices, serverServices } from '../projects/destinations';
import type { ApprovalMode, Charter, DestinationService } from '../projects/types';
import { AGENT_CARD_TOOL, TASK_TOOL_NAMES } from './taskTools';
import { APPROVE_TOOL, LAUNCH_TOOL } from './prompt';

export type PolicyProvider = 'opencode' | 'claude' | 'codex';

/** Who is asking: the orchestrator, the communicator (the one member that may post outside the team), or any other member. */
export type PolicyRole = 'orchestrator' | 'communicator' | 'member';

export type PolicyRequest = Pick<AgentPermissionRequest, 'name' | 'kind'> & Partial<Pick<AgentPermissionRequest, 'mcp' | 'input' | 'title' | 'description' | 'detail'>>;

/** What the policy needs of the team: the charter's rules, or the defaults for a team that has none yet. */
export interface PolicyRules {
  approval: ApprovalMode;
  external: 'ask' | 'auto';
  externalTools: string[];
  externalRead: string[];
  destinations?: Charter['destinations'];
}

/** A team with no charter yet (the orchestrator before approval, a member added by hand): the safe defaults. */
export const DEFAULT_RULES: PolicyRules = { approval: 'orchestrator-only', external: 'ask', externalTools: [...DEFAULT_EXTERNAL_TOOLS], externalRead: [] };

export function rulesOf(charter: Charter | undefined): PolicyRules {
  if (!charter) return DEFAULT_RULES;
  return { approval: charter.approval, external: charter.external, externalTools: charter.externalTools, externalRead: charter.externalRead, destinations: charter.destinations };
}

/** What a request is, for the policy. */
export type RequestClass =
  /** One of the team's own tools. */
  | { kind: 'team-tool'; tool: string }
  /** A plan, a question or a mode switch: the user's to answer, never auto-allowed. */
  | { kind: 'interaction' }
  /** A tool of an external MCP server (Slack, Atlassian). `read` when it matches `externalRead`. */
  | { kind: 'external'; server: string; tool: string; read: boolean; services: DestinationService[] }
  /** A shell command that posts to GitHub (a comment, a review, an issue, an API write). */
  | { kind: 'gh-write' }
  /** A request the provider only raises because the plugin made it ask (opencode's reads): never the user's business. */
  | { kind: 'quiet' }
  /** A read-only shell command (`git status`, `gh pr view`) or a read tool of iterm-mcp: the orchestrator's safe list. */
  | { kind: 'safe-read'; what: 'shell' | 'iterm' }
  /** Everything else the provider asked about: a shell command, an edit, a directory outside the workspace, another MCP tool. */
  | { kind: 'action'; what: 'shell' | 'edit' | 'external-directory' | 'mcp' | 'other' };

export type Verdict =
  | { action: 'allow'; class: RequestClass; reason: string }
  | { action: 'deny'; class: RequestClass; reason: string; message: string }
  | { action: 'user'; class: RequestClass; reason: string };

const TEAM_TOOLS: ReadonlySet<string> = new Set([...TASK_TOOL_NAMES, AGENT_CARD_TOOL, LAUNCH_TOOL, APPROVE_TOOL]);

/** opencode's own tools: any other action name is an MCP tool (`<server>_<tool>`). */
const OPENCODE_BUILTINS: ReadonlySet<string> = new Set([
  'read', 'edit', 'shell', 'bash', 'glob', 'grep', 'list', 'external_directory', 'task', 'subagent', 'todowrite', 'question',
  'webfetch', 'websearch', 'codesearch', 'repo_clone', 'repo_overview', 'lsp', 'doom_loop', 'skill',
]);

/** Requests that opencode asks about only because the team's sessions ask for everything, and Claude's read-only tools: the plugin always allows them. */
const QUIET: Record<PolicyProvider, ReadonlySet<string>> = {
  opencode: new Set(['read', 'glob', 'grep', 'list', 'lsp', 'todowrite', 'skill', 'codesearch', 'repo_overview', 'task', 'subagent']),
  claude: new Set(['Read', 'Glob', 'Grep', 'LS', 'TodoWrite', 'NotebookRead', 'BashOutput', 'KillShell', 'Task', 'Agent']),
  codex: new Set(),
};

/** iterm-mcp tools that only look at panes. */
const ITERM_READ_TOOLS: ReadonlySet<string> = new Set(['list_sessions', 'read_terminal_output', 'wait_for_sessions']);

const SAFE_GIT = /^git(?:\s+-C\s+\S+)?\s+(?:(?:status|log|diff|show|rev-parse|ls-files|ls-remote|blame|describe|shortlog|cat-file|stash\s+list|config\s+--get\S*)(?:\s|$)|worktree\s+list(?:\s+--porcelain)?$|remote(?:\s+-v)?$|branch(?:\s+(?:-a|-r|-v|-vv|--all|--remotes|--list|--show-current))*$)/;
const SAFE_GH = /^gh\s+(?:pr\s+(?:view|diff|list|status|checks)|run\s+(?:view|list)|repo\s+view|auth\s+status)(?:\s|$)/;
const SAFE_PLAIN = /^(?:pwd|ls|date|whoami)(?:\s|$)/;
/** Flags that make an otherwise read-only git command write a file or run another program. */
const UNSAFE_FLAGS = /(?:^|\s)(?:--output(?:=|\s|$)|-o\s|--ext-diff|--textconv|--exec|--open-files-in-pager|-c\s|--config)/;

/**
 * Whether a shell command only reads: one simple command from a short list (git status, log, diff, show and the like; gh pr
 * view, diff, list, checks; pwd, ls), with no pipe, redirection, substitution or second command. Anything else is not safe.
 */
export function isReadOnlyShell(text: string): boolean {
  const command = text.trim();
  if (!command || /[;&|<>`$()\n\\]/.test(command)) return false;
  if (UNSAFE_FLAGS.test(command)) return false;
  return SAFE_GIT.test(command) || SAFE_GH.test(command) || SAFE_PLAIN.test(command);
}

const CLAUDE_EDITS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);

/** The MCP server and tool a request is for, when it is for an MCP tool. */
export function mcpIdentity(request: Pick<PolicyRequest, 'name' | 'mcp'>, provider: PolicyProvider): { server: string; tool: string } | undefined {
  if (request.mcp) return { server: request.mcp.server, tool: request.mcp.tool };
  const { name } = request;
  if (provider === 'claude') {
    const packed = /^mcp__(.+?)__(.+)$/.exec(name);
    return packed ? { server: packed[1], tool: packed[2] } : undefined;
  }
  if (provider === 'codex') {
    if (name.startsWith('Codex')) return undefined;
    const dot = name.indexOf('.');
    return dot > 0 ? { server: name.slice(0, dot), tool: name.slice(dot + 1) } : undefined;
  }
  if (OPENCODE_BUILTINS.has(name)) return undefined;
  const cut = name.indexOf('_');
  return cut > 0 ? { server: name, tool: name.slice(cut + 1) } : { server: name, tool: name };
}

/** The team tool a request is for, from its MCP identity or the packed names `paseo_<tool>`, `mcp__paseo__<tool>` and `paseo.<tool>`. */
export function teamToolOf(request: Pick<PolicyRequest, 'name' | 'mcp'>): string | undefined {
  if (request.mcp) return request.mcp.server === 'paseo' && TEAM_TOOLS.has(request.mcp.tool) ? request.mcp.tool : undefined;
  const packed = /^(?:mcp__paseo__|paseo[._])(.+)$/.exec(request.name);
  return packed && TEAM_TOOLS.has(packed[1]) ? packed[1] : undefined;
}

const globToRegExp = (glob: string) => new RegExp(`^${glob.split('*').map(part => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`, 'i');

/** Whether `externalRead` names this tool: a glob against the tool, the full name or `<server>_<tool>`. */
export function isExternalRead(globs: readonly string[], request: Pick<PolicyRequest, 'name'>, identity: { server: string; tool: string }): boolean {
  const names = [identity.tool, request.name, `${identity.server}_${identity.tool}`];
  return globs.some(glob => names.some(name => globToRegExp(glob.trim()).test(name)));
}

/** Matches the server broadly (a substring, either way of naming it) so that a differently registered name still counts: it fails closed. */
const matchesExternal = (externalTools: readonly string[], identity: { server: string; tool: string }) =>
  externalTools.some(ext => ext.trim() && identity.server.toLowerCase().includes(ext.trim().toLowerCase()));

/** All the text a request has for the command it runs: the shell input, its detail, its description and title. */
export function commandText(request: Pick<PolicyRequest, 'input' | 'detail' | 'description' | 'title'>): string {
  const parts: string[] = [];
  const add = (value: unknown) => {
    if (typeof value === 'string') parts.push(value);
    else if (Array.isArray(value)) parts.push(value.filter(v => typeof v === 'string').join(' '));
  };
  const input = request.input as Record<string, unknown> | undefined;
  const detail = request.detail as Record<string, unknown> | undefined;
  add(input?.command);
  add(input?.cmd);
  add(detail?.command);
  add(request.description);
  add(request.title);
  return parts.join('\n');
}

const GH_FLAGS = String.raw`(?:\s+-{1,2}[\w-]+(?:[=\s]+[^\s-]\S*)?)*`;
const GH_COMMENT = new RegExp(String.raw`\bgh${GH_FLAGS}\s+pr${GH_FLAGS}\s+(?:comment|review)\b`);
const GH_ISSUE = new RegExp(String.raw`\bgh${GH_FLAGS}\s+issue\b`);
const GH_API = /\bgh\s+api\b([^\n;|&]*)/g;

/**
 * Whether a command posts to GitHub: `gh pr comment|review`, `gh issue ...`, or `gh api` with a method other than GET or
 * with fields (`graphql` only when it is a mutation). The match is over the text, so it also sees `bash -c '...'`. A
 * coder's own `git push` and `gh pr create` are not external.
 */
export function isGhWrite(text: string): boolean {
  if (GH_COMMENT.test(text) || GH_ISSUE.test(text)) return true;
  for (const match of text.matchAll(GH_API)) {
    const args = match[1];
    if (/\bgraphql\b/.test(args)) {
      if (/\bmutation\b/i.test(text)) return true;
      continue;
    }
    const method = /(?:-X|--method)[=\s]+['"]?([A-Za-z]+)/.exec(args);
    if (method && method[1].toUpperCase() !== 'GET') return true;
    if (/(?:^|\s)(?:-f|-F|--field|--raw-field|--input)\b/.test(args) && !(method && method[1].toUpperCase() === 'GET')) return true;
  }
  return false;
}

const isShellRequest = (name: string, provider: PolicyProvider) =>
  (provider === 'opencode' && (name === 'shell' || name === 'bash')) || (provider === 'claude' && name === 'Bash') || (provider === 'codex' && name === 'CodexBash');

/**
 * The command a shell request runs, from the field that holds the command itself. opencode raises the command as the request's
 * description (the model's own description of what it does is never used for a request that has a command field).
 */
function shellCommand(request: Pick<PolicyRequest, 'input' | 'detail' | 'description'>, provider: PolicyProvider): string {
  const input = request.input as Record<string, unknown> | undefined;
  const detail = request.detail as Record<string, unknown> | undefined;
  const found = [input?.command, input?.cmd, detail?.command].find(value => typeof value === 'string' || Array.isArray(value));
  if (found !== undefined) return Array.isArray(found) ? found.filter(part => typeof part === 'string').join(' ') : (found as string);
  return provider === 'opencode' && typeof request.description === 'string' ? request.description : '';
}

export function classify(request: PolicyRequest, provider: PolicyProvider, rules: Pick<PolicyRules, 'externalTools' | 'externalRead'>): RequestClass {
  const team = teamToolOf(request);
  if (team) return { kind: 'team-tool', tool: team };
  if (request.kind === 'plan' || request.kind === 'question' || request.kind === 'mode') return { kind: 'interaction' };
  const identity = mcpIdentity(request, provider);
  if (identity && matchesExternal(rules.externalTools, identity)) {
    return { kind: 'external', ...identity, read: isExternalRead(rules.externalRead, request, identity), services: serverServices(identity.server) };
  }
  if (isGhWrite(commandText(request))) return { kind: 'gh-write' };
  if (identity && /^iterm-mcp$/i.test(identity.server) && ITERM_READ_TOOLS.has(identity.tool)) return { kind: 'safe-read', what: 'iterm' };
  if (identity) return { kind: 'action', what: 'mcp' };
  if (QUIET[provider].has(request.name)) return { kind: 'quiet' };
  if (isShellRequest(request.name, provider) && isReadOnlyShell(shellCommand(request, provider))) return { kind: 'safe-read', what: 'shell' };
  if (provider === 'opencode') {
    if (request.name === 'edit') return { kind: 'action', what: 'edit' };
    if (request.name === 'external_directory') return { kind: 'action', what: 'external-directory' };
    if (request.name === 'shell' || request.name === 'bash') return { kind: 'action', what: 'shell' };
  }
  if (provider === 'claude') {
    if (request.name === 'Bash') return { kind: 'action', what: 'shell' };
    if (CLAUDE_EDITS.has(request.name)) return { kind: 'action', what: 'edit' };
  }
  if (provider === 'codex') {
    if (request.name === 'CodexBash') return { kind: 'action', what: 'shell' };
    if (request.name === 'CodexFileChange') return { kind: 'action', what: 'edit' };
  }
  return { kind: 'action', what: 'other' };
}

const EXTERNAL_DENIED = (what: string) =>
  `${what} posts outside the team, and only the communicator may do that. Send the request to the communicator with task_send (or to the orchestrator, who asks the user); do not try another way.`;

/** What the communicator may do with a post: ask the user, or go ahead when the charter says `auto` and the user approved that destination. */
function communicatorPosts(rules: PolicyRules, services: readonly DestinationService[]): { action: 'allow' | 'user'; reason: string } {
  if (rules.external === 'ask') return { action: 'user', reason: 'the charter says external: ask' };
  const granted = grantedServices(rules.destinations);
  if (services.length > 0 && services.some(service => granted.includes(service))) return { action: 'allow', reason: 'external: auto and the destination is approved' };
  return { action: 'user', reason: 'external: auto, but no approved destination covers this tool' };
}

/** The table of design 6.3: what happens to one request. */
export function decide(request: PolicyRequest, who: { provider: PolicyProvider; role: PolicyRole }, rules: PolicyRules): Verdict {
  const found = classify(request, who.provider, rules);
  // The safe list is the orchestrator's: it is the user's own session, whose own permission settings decide the rest. For a member a read-only command is an action like any other.
  const cls: RequestClass = found.kind === 'safe-read' && who.role !== 'orchestrator' ? { kind: 'action', what: found.what === 'iterm' ? 'mcp' : 'shell' } : found;
  const allow = (reason: string): Verdict => ({ action: 'allow', class: cls, reason });
  const user = (reason: string): Verdict => ({ action: 'user', class: cls, reason });
  const deny = (reason: string, message: string): Verdict => ({ action: 'deny', class: cls, reason, message });

  switch (cls.kind) {
    case 'team-tool':
      return allow('a team tool');
    case 'interaction':
      return user('a plan, question or mode change is the user\'s to answer');
    case 'quiet':
      return allow('read-only: the provider does not ask about it');
    case 'safe-read':
      return allow('read-only: on the orchestrator\'s safe list');
    case 'external':
      if (cls.read) return allow('matches external-read');
      if (who.role === 'orchestrator') return user('the orchestrator\'s posts always go to the user');
      if (who.role === 'member') return deny('only the communicator may use external tools', EXTERNAL_DENIED(`${cls.server} ${cls.tool}`.trim()));
      return { ...communicatorPosts(rules, cls.services), class: cls };
    case 'gh-write':
      if (who.role === 'orchestrator') return user('the orchestrator\'s posts always go to the user');
      if (who.role === 'member') return deny('only the communicator may post to GitHub', EXTERNAL_DENIED('This gh command'));
      return { ...communicatorPosts(rules, ['github']), class: cls };
    case 'action':
      switch (rules.approval) {
        case 'approve-all':
          return allow('approve-all');
        case 'orchestrator-only':
          return who.role === 'orchestrator' ? user('orchestrator-only: the orchestrator\'s own prompts go to the user') : allow('orchestrator-only: members\' prompts are answered');
        case 'everywhere':
          return user('everywhere: every prompt goes to the user');
      }
  }
}
