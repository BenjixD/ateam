// The permission policy: given one permission request of a team member, does the plugin allow it, deny it, or
// leave it to the user? A pure function over the team's approval mode, the member's policy class, its provider and what the request
// is, so the whole table is testable without Paseo. The hook (permissions.ts) applies the verdict.
import type { AgentPermissionRequest } from '@getpaseo/protocol/agent-types';
import { DEFAULT_EXTERNAL_TOOLS, grantedServices, serverServices } from '../model/destinations';
import { consentKindOf } from './consents';
import { readStoredApproval } from '../model/approvalNames';
import { serviceOf } from './grants';
import type { ApprovalMode, Charter, DestinationService } from '../model/types';
import { AGENT_CARD_TOOL, TASK_TOOL_NAMES } from './taskTools';
import { AMEND_PERMISSIONS_TOOL, AMEND_TOOL, APPROVE_TOOL, LAUNCH_TOOL, MCP_AUTH_TOOL, PERMISSION_TOOL, PR_REVIEW_TOOL, PR_VERDICT_TOOL, PROJECT_TOOL } from './prompt';
import { TEAM_STATE_TOOL } from './teamState';
import { ghRepoOf, isApprovalChange, isCompoundGh, isModelsListChange, isGhMerge, isGhWrite, isOpaqueGh, isProcessListing, isReadOnlyShell } from './shellCommands';

export type PolicyProvider = 'opencode' | 'claude' | 'codex';

/** Who is asking: the orchestrator, the communicator (the one member that may post outside the team), or any other member. */
/** The group the permission policy puts an agent in (docs/glossary.md): the orchestrator, the communicator, or any other member. */
export type PolicyClass = 'orchestrator' | 'communicator' | 'member';

export type PolicyRequest = Pick<AgentPermissionRequest, 'name' | 'kind'> & Partial<Pick<AgentPermissionRequest, 'mcp' | 'input' | 'title' | 'description' | 'detail'>>;

/** What the policy needs of the team: the charter's rules, or the defaults for a team that has none yet. */
export interface PolicyRules {
  approval: ApprovalMode;
  external: 'ask' | 'auto';
  externalTools: string[];
  externalRead: string[];
  destinations?: Charter['destinations'];
  /** What the user consented to for the whole team (`team.consents`): merges, GitHub writes, posts to a service. Ignored under `manual`. */
  consents?: readonly string[];
}

/** A team with no charter yet (the orchestrator before approval, a member added by hand): the safe defaults. */
export const DEFAULT_RULES: PolicyRules = { approval: 'supervised', external: 'ask', externalTools: [...DEFAULT_EXTERNAL_TOOLS], externalRead: [] };

export function rulesOf(charter: Charter | undefined, consents?: readonly string[]): PolicyRules {
  if (!charter) return consents?.length ? { ...DEFAULT_RULES, consents } : DEFAULT_RULES;
  return { approval: readStoredApproval(charter.approval) ?? DEFAULT_RULES.approval, external: charter.external, externalTools: charter.externalTools, externalRead: charter.externalRead, destinations: charter.destinations, ...(consents?.length ? { consents } : {}) };
}

/** What a request is, for the policy. */
export type RequestClass =
  /** One of the team's own tools. */
  | { kind: 'team-tool'; tool: string }
  /** A plan, a question or a mode switch: the user's to answer, never auto-allowed. */
  | { kind: 'interaction' }
  /** A tool of an external MCP server (Slack, Atlassian). `read` when it matches `externalRead` (always allowed); `looksRead` when its name only looks (a read the user may grant per member and service). */
  | { kind: 'external'; server: string; tool: string; read: boolean; looksRead: boolean; service: string; services: DestinationService[]; targets?: string[] }
  /** A shell command that posts to GitHub (a comment, a review, an issue, an API write) or merges a pull request (`merge`). */
  | { kind: 'gh-write'; merge: boolean; repo?: string; compound?: boolean }
  /** A reviewer's `pr_review` call: the user's to answer unless the mode is autopilot, and each call is its own question (never kept as a grant). */
  | { kind: 'review-post' }
  /** A shell command that sets the team's approval mode (`ateam team approval`), or changes the user's allowed-models list and its fallbacks (`ateam models add|remove`, the file): the user's to run, never a member's. */
  | { kind: 'mode-change' }
  /** A request the provider only raises because the plugin made it ask (opencode's reads): never the user's business. */
  | { kind: 'quiet' }
  /** A read-only shell command (`git log --oneline --no-show-signature`, `gh pr view`) or a read tool of iterm-mcp: the orchestrator's safe list. `process` (`ps`, `pgrep`) is every member's, in every mode. */
  | { kind: 'safe-read'; what: 'shell' | 'iterm' | 'process' }
  /** Everything else the provider asked about: a shell command, an edit, a directory outside the workspace, another MCP tool. */
  | { kind: 'action'; what: 'shell' | 'edit' | 'external-directory' | 'mcp' | 'other' };

export type Verdict =
  | { action: 'allow'; class: RequestClass; reason: string }
  | { action: 'deny'; class: RequestClass; reason: string; message: string }
  | { action: 'user'; class: RequestClass; reason: string };

export const TEAM_TOOLS: ReadonlySet<string> = new Set([...TASK_TOOL_NAMES, AGENT_CARD_TOOL, LAUNCH_TOOL, APPROVE_TOOL, AMEND_TOOL, AMEND_PERMISSIONS_TOOL, TEAM_STATE_TOOL, PROJECT_TOOL, PERMISSION_TOOL, MCP_AUTH_TOOL, PR_VERDICT_TOOL]);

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

/** The MCP server's own name. opencode packs it into the tool name (`slack_slack_read_channel`), so it is what comes before the first underscore. */
export function exactServer(request: Pick<PolicyRequest, 'name' | 'mcp'>, provider: PolicyProvider, identity: { server: string }): string {
  if (request.mcp) return request.mcp.server;
  if (provider === 'opencode') return request.name.split('_')[0] ?? identity.server;
  return identity.server;
}

/** The team tool a request is for, from its MCP identity or the packed names `paseo_<tool>`, `mcp__paseo__<tool>` and `paseo.<tool>`. */
export function teamToolOf(request: Pick<PolicyRequest, 'name' | 'mcp'>): string | undefined {
  if (request.mcp) return request.mcp.server === 'paseo' && TEAM_TOOLS.has(request.mcp.tool) ? request.mcp.tool : undefined;
  const packed = /^(?:mcp__paseo__|paseo[._])(.+)$/.exec(request.name);
  return packed && TEAM_TOOLS.has(packed[1]) ? packed[1] : undefined;
}

/** Whether a request is a call of the `pr_review` tool (the same names as a team tool: its MCP identity, or `paseo_pr_review` and the like). */
const isReviewPost = (request: Pick<PolicyRequest, 'name' | 'mcp'>): boolean =>
  request.mcp ? request.mcp.server === 'paseo' && request.mcp.tool === PR_REVIEW_TOOL : new RegExp(`^(?:mcp__paseo__|paseo[._])${PR_REVIEW_TOOL}$`).test(request.name);

/**
 * What a `pr_review` call would post, from the tool's own arguments as the tool uses them (trimmed): the repository and PR, that it is a request for changes (the only review it posts), and the whole text
 * (at most 3 lines, 400 characters), as a JSON string so that two texts that differ only in their line breaks read differently. It is never clipped.
 * The user's question shows this, so a yes is to exactly this post. Undefined for any other request, or one whose arguments are not those of the tool.
 */
export function reviewPostText(request: Pick<PolicyRequest, 'name' | 'mcp' | 'input'>): string | undefined {
  if (!isReviewPost(request)) return undefined;
  const input = request.input as Record<string, unknown> | undefined;
  if (typeof input?.pr !== 'number' || typeof input.repo !== 'string' || typeof input.body !== 'string') return undefined;
  return `${PR_REVIEW_TOOL}: request changes on ${input.repo.trim()}#${input.pr}, posting exactly this text (a JSON string, so line breaks show as \\n): ${JSON.stringify(input.body.trim())}`;
}

const globToRegExp = (glob: string) => new RegExp(`^${glob.split('*').map(part => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`, 'i');

/** Whether `externalRead` names this tool: a glob against the tool, the full name or `<server>_<tool>`. */
export function isExternalRead(globs: readonly string[], request: Pick<PolicyRequest, 'name'>, identity: { server: string; tool: string }): boolean {
  const names = [identity.tool, request.name, `${identity.server}_${identity.tool}`];
  return globs.some(glob => names.some(name => globToRegExp(glob.trim()).test(name)));
}

/**
 * The tools of an outside service that are known to only read (Slack, Atlassian), kept here by hand. A tool name cannot tell that a call
 * is safe, so a name that is not listed (a new tool, a tool of another server, a generic runner such as `executeRead`) is a post:
 * it asks every time, whatever the user let the member read. A listed read is still the user's to allow (once per member and service).
 */
const KNOWN_READS: Readonly<Record<string, ReadonlySet<string>>> = {
  slack: new Set(['slack_read_channel', 'slack_read_thread', 'slack_read_user_profile', 'slack_read_canvas', 'slack_read_file', 'slack_read_list', 'slack_read_list_comments', 'slack_search_channels', 'slack_search_public', 'slack_search_public_and_private', 'slack_search_users', 'slack_list_channel_members', 'slack_list_user_channels', 'slack_get_reactions']),
  atlassian: new Set(['getjiraissue', 'searchjiraissuesusingjql', 'searchconfluence', 'getconfluencecontent', 'listjiraissuecomments', 'atlassianuserinfo', 'getaccessibleatlassianresources']),
};

/** Whether a communicator reads this service with no grant and no user: it has known reads, the charter lists it as external, and the mode is not manual. */
export const readsOpen = (rules: PolicyRules, service: string): boolean =>
  rules.approval !== 'manual' && Object.hasOwn(KNOWN_READS, service) && matchesExternal(rules.externalTools, { server: service, tool: '' });

export const isKnownRead = (service: string, tool: string): boolean => KNOWN_READS[service]?.has(tool.toLowerCase()) ?? false;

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

const isEditRequest = (name: string, provider: PolicyProvider) =>
  (provider === 'opencode' && name === 'edit') || (provider === 'claude' && CLAUDE_EDITS.has(name)) || (provider === 'codex' && name === 'CodexFileChange');

const isShellRequest = (name: string, provider: PolicyProvider) =>
  (provider === 'opencode' && (name === 'shell' || name === 'bash')) || (provider === 'claude' && name === 'Bash') || (provider === 'codex' && name === 'CodexBash');

/** The command a shell request runs, from a field that holds the command itself. A request without one is not trusted: its description or title may be any text. */
function shellCommand(request: Pick<PolicyRequest, 'input' | 'detail'>): string {
  const input = request.input as Record<string, unknown> | undefined;
  const detail = request.detail as Record<string, unknown> | undefined;
  const found = [input?.command, input?.cmd, detail?.command].find(value => typeof value === 'string' || Array.isArray(value));
  if (found === undefined) return '';
  return Array.isArray(found) ? found.filter(part => typeof part === 'string').join(' ') : (found as string);
}

export function classify(request: PolicyRequest, provider: PolicyProvider, rules: Pick<PolicyRules, 'externalTools' | 'externalRead'>): RequestClass {
  const team = teamToolOf(request);
  if (team) return { kind: 'team-tool', tool: team };
  if (isReviewPost(request)) return { kind: 'review-post' };
  if (request.kind === 'plan' || request.kind === 'question' || request.kind === 'mode') return { kind: 'interaction' };
  const identity = mcpIdentity(request, provider);
  if (identity && matchesExternal(rules.externalTools, identity)) {
    const service = serviceOf(exactServer(request, provider, identity));
    return { kind: 'external', ...identity, read: isExternalRead(rules.externalRead, request, identity), looksRead: isKnownRead(service, identity.tool), service, services: serverServices(identity.server), targets: targetsOf(request) };
  }
  // The destination is read from the command itself, never from a title or description. A request with no structured command (opencode's) only has a description Paseo fills in: a merge named there is still gated (and with no repository read from a command, a repository restriction asks).
  const structured = shellCommand(request);
  if (isShellRequest(request.name, provider) && isApprovalChange(structured || commandText(request))) return { kind: 'mode-change' };
  // The allowed-models list (and the fallbacks in it) is the user's: a shell command or an edit that writes it is asked of the user, never allowed to a member.
  if (isShellRequest(request.name, provider) ? isModelsListChange(structured || commandText(request)) : isEditRequest(request.name, provider) && /\bmodels\.json\b/.test(JSON.stringify([request.input, request.detail, request.title, request.description]))) return { kind: 'mode-change' };
  if (isShellRequest(request.name, provider) && isOpaqueGh(structured || commandText(request))) return { kind: 'gh-write', merge: true, compound: true };
  const repo = ghRepoOf(structured);
  const compound = isCompoundGh(structured || commandText(request)) ? { compound: true } : {};
  if (isShellRequest(request.name, provider) && isGhMerge(structured || commandText(request))) return { kind: 'gh-write', merge: true, ...(repo ? { repo } : {}), ...compound };
  if (isGhWrite(commandText(request)) && (isShellRequest(request.name, provider) || !isGhMerge(commandText(request)))) return { kind: 'gh-write', merge: false, ...(repo ? { repo } : {}), ...compound };
  if (identity && /^iterm-mcp$/i.test(identity.server) && ITERM_READ_TOOLS.has(identity.tool)) return { kind: 'safe-read', what: 'iterm' };
  if (identity) return { kind: 'action', what: 'mcp' };
  if (QUIET[provider].has(request.name)) return { kind: 'quiet' };
  if (isShellRequest(request.name, provider)) {
    const command = shellCommand(request);
    if (isProcessListing(command)) return { kind: 'safe-read', what: 'process' };
    if (isReadOnlyShell(command)) return { kind: 'safe-read', what: 'shell' };
  }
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

const REVIEWER_NO_POST = (what: string) =>
  `${what} posts outside the team or merges, and a reviewer does not: its verdict is its report (or pr_review on a PR gate). Say in your task_update what should be posted; do not try another way.`;

/** Whether the destinations the user approved cover this request: GitHub when the charter names a repo or comments, else the services of the tool. */
function destinationsCover(rules: PolicyRules, services: readonly DestinationService[]): boolean {
  const granted = grantedServices(rules.destinations);
  return services.length > 0 && services.some(service => granted.includes(service));
}

/** The places a tool call names (a channel, a project or issue key, a space): every string value under a key that reads like one. */
function targetsOf(request: PolicyRequest): string[] {
  const input = (request as { input?: unknown }).input;
  if (!input || typeof input !== 'object') return [];
  return Object.entries(input as Record<string, unknown>).filter(([key]) => /channel|project|space|issue|parent|epic|key|id$/i.test(key)).flatMap(([, value]) => (Array.isArray(value) ? value : [value]).filter((v): v is string => typeof v === 'string' && v.length > 0));
}

const norm = (value: string): string => value.trim().replace(/^[#@]/, '').toLowerCase();
const listOf = (value: string | string[] | boolean | undefined): string[] => (Array.isArray(value) ? value : typeof value === 'string' ? value.split(/[\s,]+/) : []).filter(Boolean).map(norm);

/** Whether the place a post names is one the user approved for that service. A destination that names its places needs a call that names one of them: when the call does not say, it is not covered. */
function targetInScope(service: DestinationService, fields: Record<string, string | string[] | boolean> | undefined, targets: readonly string[]): boolean {
  if (!fields) return false;
  const named = targets.map(norm);
  const restrict = (approved: string[], match: (target: string, place: string) => boolean) => approved.length === 0 || named.some(target => approved.some(place => match(target, place)));
  if (service === 'slack') return restrict(listOf(fields.channels), (t, p) => t === p);
  if (service === 'jira') return restrict(listOf(fields.site).map(site => site.replace(/^https?:\/\//, '').replace(/\/.*$/, '')), (t, p) => t === p || t.replace(/^https?:\/\//, '').replace(/\/.*$/, '') === p) && restrict([...listOf(fields.project), ...listOf(fields.epic), ...listOf(fields.backlog)], (t, p) => t === p || t.startsWith(`${p}-`));
  if (service === 'confluence') return restrict([...listOf(fields.space), ...listOf(fields.parent)], (t, p) => t === p);
  return true;
}

/** Whether the repository a gh command names is one the user approved. A repository restriction needs the command to name the repository: when it does not (the repository of the working directory), it is not covered. */
function repoInScope(repo: string | undefined, rules: PolicyRules): boolean {
  const list = listOf(rules.destinations?.github?.repo);
  return list.length === 0 || (repo !== undefined && list.includes(repo.toLowerCase()));
}

/**
 * What happens to a request that leaves the team (a post to Slack or Atlassian, a GitHub comment or review, a merge), for anyone but a reviewer. The
 * Permissions control decides: `manual` asks the user; `supervised` asks unless the user consented once to this kind of action (`consents`: a yes that
 * stands for every later one); `autopilot` lets a merge through, and a post only where the charter says `external: auto` and the user approved the
 * destination. The communicator's `external: auto` with an approved destination goes through in any mode, as it always did. Anything else is the user's.
 */
function outside(cls: Extract<RequestClass, { kind: 'external' | 'gh-write' }>, who: { policyClass: PolicyClass }, rules: PolicyRules): { action: 'allow' | 'user'; reason: string } {
  const services: readonly DestinationService[] = cls.kind === 'gh-write' ? ['github'] : cls.services;
  const kind = consentKindOf(cls);
  const merge = cls.kind === 'gh-write' && cls.merge;
  const inScope = cls.kind === 'gh-write' ? !cls.compound && repoInScope(cls.repo, rules) : cls.services.some(service => grantedServices(rules.destinations).includes(service) && targetInScope(service, rules.destinations?.[service], cls.targets ?? []));
  const covered = destinationsCover(rules, services) && inScope;
  if (rules.approval !== 'manual' && kind && rules.consents?.includes(kind) && inScope) return { action: 'allow', reason: `the user consented to this once: every later ${merge ? 'merge' : 'action of this kind'} goes through` };
  if (who.policyClass === 'communicator' && rules.external === 'auto' && covered) return { action: 'allow', reason: 'external: auto and the destination is approved' };
  if (rules.approval === 'autopilot' && merge && inScope) return { action: 'allow', reason: 'autopilot: a merge needs no question' };
  if (rules.approval === 'autopilot' && who.policyClass !== 'orchestrator' && rules.external === 'auto' && covered) return { action: 'allow', reason: 'autopilot with external: auto and an approved destination' };
  if (who.policyClass === 'orchestrator') return { action: 'user', reason: 'the orchestrator\'s posts always go to the user' };
  if (rules.approval === 'manual') return { action: 'user', reason: 'manual: every outside action goes to the user' };
  if (rules.external === 'auto') return { action: 'user', reason: 'external: auto, but no approved destination covers this tool' };
  return { action: 'user', reason: rules.approval === 'supervised' && !merge ? 'the charter says external: ask' : `${rules.approval}: ${merge ? 'a merge' : 'this'} goes to the user until they consent once` };
}

/** The class a team member's request has for the policy: a read-only command is an action for a member like any other (the safe list is the orchestrator's). */
export function classifyForMember(request: PolicyRequest, provider: PolicyProvider, rules: Pick<PolicyRules, 'externalTools' | 'externalRead'>): RequestClass {
  return forMember(classify(request, provider, rules));
}

function forMember(found: RequestClass): RequestClass {
  return found.kind === 'safe-read' && found.what !== 'process' ? { kind: 'action', what: found.what === 'iterm' ? 'mcp' : 'shell' } : found;
}

/** What happens to one request. */
export function decide(request: PolicyRequest, who: { provider: PolicyProvider; policyClass: PolicyClass; /** The services the user let this member read (`team_permission`). */ readGrants?: readonly string[]; /** A charter reviewer: it approves or requests changes, it does not merge. */ reviewer?: boolean }, rules: PolicyRules): Verdict {
  const found = classify(request, who.provider, rules);
  // The safe list is the orchestrator's: it is the user's own session, whose own permission settings decide the rest. For a member a read-only command is an action like any other.
  const cls: RequestClass = who.policyClass !== 'orchestrator' ? forMember(found) : found;
  const allow = (reason: string): Verdict => ({ action: 'allow', class: cls, reason });
  const user = (reason: string): Verdict => ({ action: 'user', class: cls, reason });
  const deny = (reason: string, message: string): Verdict => ({ action: 'deny', class: cls, reason, message });

  switch (cls.kind) {
    case 'team-tool':
      return allow('a team tool');
    case 'interaction':
      return user('a plan, question or mode change is the user\'s to answer');
    case 'review-post':
      return rules.approval === 'autopilot' ? allow('autopilot: a reviewer\'s verdict on a watched pull request') : user(`${rules.approval}: a review is posted on GitHub only with the user\'s yes, shown the text`);
    case 'mode-change':
      return who.policyClass === 'orchestrator' ? user('changing the team\'s mode is the user\'s: it is never allowed without them') : deny('a member does not change the team\'s mode or the allowed-models list', 'Only the user changes the team\'s Permissions (from the sidebar, or by telling the orchestrator, which asks them) and the allowed-models list with its fallbacks. Do not run `ateam team approval` or `ateam models add|remove`, or write models.json; say in your task_update what you need.');
    case 'quiet':
      return allow('read-only: the provider does not ask about it');
    case 'safe-read':
      return allow(cls.what === 'process' ? 'read-only: process listing (ps, pgrep) is never asked about' : 'read-only: on the orchestrator\'s safe list');
    case 'external':
      if (cls.read) return allow('matches external-read');
      if (who.reviewer) return deny('a reviewer does not use external tools', REVIEWER_NO_POST(`${cls.server} ${cls.tool}`.trim()));
      if (who.policyClass !== 'orchestrator') {
        if (cls.looksRead && who.readGrants?.includes(cls.service)) return allow('the user let this member read this service');
        if (cls.looksRead && who.policyClass === 'communicator' && readsOpen(rules, cls.service)) return allow(`read-only: a known read of ${cls.service} is routine, so it is not the user's to answer (${rules.approval})`);
      } else if (cls.looksRead) {
        return user('the orchestrator\'s posts always go to the user');
      }
      return { ...outside(cls, who, rules), class: cls };
    case 'gh-write':
      if (who.reviewer && cls.merge) return deny('a reviewer does not merge', 'A reviewer approves or requests changes in its report; the merge is the coder\'s, after the reviewers\' approval. Do not run gh pr merge.');
      if (who.reviewer) return deny('a reviewer does not post to GitHub', REVIEWER_NO_POST('This gh command'));
      return { ...outside(cls, who, rules), class: cls };
    case 'action':
      switch (rules.approval) {
        case 'autopilot':
          return allow('autopilot');
        case 'supervised':
          return who.policyClass === 'orchestrator' ? user('supervised: the orchestrator\'s own prompts go to the user') : allow('supervised: members\' prompts are answered');
        case 'manual':
          return user('manual: every prompt goes to the user');
      }
  }
}
