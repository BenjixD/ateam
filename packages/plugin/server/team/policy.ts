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
  /** A read-only shell command (`git log --oneline --no-show-signature`, `gh pr view`) or a read tool of iterm-mcp: the orchestrator's safe list. */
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

/** A word of a safe command: letters, digits and the punctuation of paths, refs, URLs and `--flag=value`. No quote, glob, space, `$`, `~user` tricks beyond `~`, or shell syntax. */
const SAFE_WORD = /^[\w@%+=:,./~^-]+$/;

/** What one read-only command accepts: every word that starts with `-` must match `flags` (exactly; there is no other way in), the rest are operands. */
interface Grammar {
  flags: readonly RegExp[];
  /** Operands (paths, refs, numbers, repositories): any word of the safe charset, or only when this holds for all the words. */
  operands?: boolean | ((words: readonly string[]) => boolean);
}

const GIT_VALUE = '[\\w@%+:,./~^-]+';

/**
 * What `git log` may take. Each of these was run against a repository whose config names a program for everything that can
 * name one (`core.fsmonitor`, `diff.<driver>.textconv`, `diff.external`, `gpg.program` with `log.showSignature`, `format.pretty`
 * and `pretty.<name>` with `%G`, `core.pager`), and none of them ran one. Patches, `--stat`, `-S`/`-G` (textconv) and `--format`
 * (`%G` runs gpg) are left out. The two flags every `git log` must carry are in `safeGitLog`.
 */
const LOG_FLAGS: readonly RegExp[] = [
  /^--(?:graph|decorate|all|no-color|merges|no-merges|first-parent|reverse|follow|abbrev-commit|no-abbrev-commit|topo-order|date-order|tags|remotes|root|name-only|name-status)$/,
  new RegExp(`^--(?:max-count|since|until|after|before|author|committer|grep|date|diff-filter|decorate|abbrev|skip)=${GIT_VALUE}$`),
  /^-\d+$/,
  /^--$/,
];
const LOG_FORMAT = /^(?:--oneline|--pretty=(?:oneline|short|medium|full|fuller|reference|raw|email))$/;

const GIT: Record<string, Grammar> = {
  describe: { flags: [/^--(?:tags|always|long|all|first-parent|contains)$/, /^--abbrev=\d+$/], operands: true },
  shortlog: { flags: [/^--(?:summary|numbered|email)$/, /^-[sne]$/, /^--$/], operands: true },
  'cat-file': { flags: [/^-[ptse]$/], operands: true },
  'rev-parse': { flags: [/^--(?:show-toplevel|show-prefix|show-cdup|git-dir|git-common-dir|absolute-git-dir|is-inside-work-tree|is-bare-repository|is-shallow-repository|abbrev-ref|symbolic-full-name|symbolic|verify|quiet|all|branches|tags|remotes)$/, /^--short(?:=\d+)?$/], operands: true },
};

/**
 * `git log` with the two flags that close the config paths to a program: `--no-show-signature` (`log.showSignature` would run
 * `gpg.program` on a signed commit) and an explicit built-in format (the default comes from `format.pretty`, which can hold `%G`).
 */
function safeGitLog(args: string[]): boolean {
  return args.includes('--no-show-signature') && args.some(a => LOG_FORMAT.test(a)) && matches({ flags: [...LOG_FLAGS, LOG_FORMAT, /^--no-show-signature$/], operands: true }, args);
}

const GIT_BRANCH_FLAGS = [/^(?:-a|-r|-v|-vv|--all|--remotes|--list|--show-current|--verbose)$/, /^--(?:contains|merged|no-merged|points-at)$/];

function safeGit(words: string[]): boolean {
  let rest = words.slice(1);
  if (rest[0] === '-C') {
    if (rest.length < 3) return false;
    rest = rest.slice(2);
  }
  const [sub, ...args] = rest;
  if (!sub) return false;
  if (sub === 'worktree') return args[0] === 'list' && args.slice(1).every(a => a === '--porcelain');
  if (sub === 'remote') return args.length === 0 || (args.length === 1 && args[0] === '-v');
  if (sub === 'log') return safeGitLog(args);
  if (sub === 'branch') {
    const listing = args.some(a => /^--(?:list|contains|merged|no-merged|points-at)$/.test(a));
    return args.every(a => (a.startsWith('-') ? GIT_BRANCH_FLAGS.some(f => f.test(a)) : listing));
  }
  const grammar = GIT[sub];
  return Boolean(grammar) && matches(grammar, args);
}

const GH_READ_FLAGS: readonly RegExp[] = [
  /^-(?:R|L|s|a|l|B|H|q|S)$/, /^-[ap]$/,
  /^--(?:repo|limit|state|author|assignee|label|base|head|search|json|app|branch|status|workflow|user|event|commit|name-only|patch|comments|required|fail-fast|log|log-failed|exit-status|compare|verbose|color|draft)(?:=[\w@%+:,./~^-]+)?$/,
];
const GH: Record<string, Grammar> = {
  'pr view': { flags: GH_READ_FLAGS, operands: true },
  'pr diff': { flags: GH_READ_FLAGS, operands: true },
  'pr list': { flags: GH_READ_FLAGS, operands: true },
  'pr status': { flags: GH_READ_FLAGS, operands: true },
  'pr checks': { flags: GH_READ_FLAGS, operands: true },
  'run view': { flags: GH_READ_FLAGS, operands: true },
  'run list': { flags: GH_READ_FLAGS, operands: true },
  'repo view': { flags: GH_READ_FLAGS, operands: true },
};

function safeGh(words: string[]): boolean {
  const grammar = GH[`${words[1]} ${words[2]}`];
  return Boolean(grammar) && matches(grammar, words.slice(3));
}

function matches(grammar: Grammar, args: readonly string[]): boolean {
  const operands = args.filter(a => !a.startsWith('-'));
  if (args.some(a => a.startsWith('-') && !grammar.flags.some(f => f.test(a)))) return false;
  if (operands.length === 0) return true;
  return typeof grammar.operands === 'function' ? grammar.operands(operands) : Boolean(grammar.operands);
}

/**
 * Whether a shell command only reads: one simple command, matched word by word against a grammar per allowed command (git status,
 * log with a built-in format, describe, rev-parse and a few more; gh pr view/diff/list/status/checks, gh run view/list, gh repo view; pwd; ls). Every flag must be in
 * that command's list, so a flag nobody listed (`--output`, `-c`, `--ext-diff`, `--exec`, `--web`, `--show-token`) is refused, and
 * the words are plain: no quotes, globs, variables, chaining, pipes, redirection or substitution. Anything else is not safe.
 */
export function isReadOnlyShell(text: string): boolean {
  const command = text.trim();
  if (!command || command.length > 500) return false;
  const words = command.split(/[ \t]+/);
  if (!words.every(word => SAFE_WORD.test(word))) return false;
  switch (words[0]) {
    case 'git': return safeGit(words);
    case 'gh': return safeGh(words);
    case 'pwd': return words.length === 1;
    case 'ls': return words.slice(1).every(word => (word.startsWith('-') ? /^-[laRth1dF]+$/.test(word) : true));
    default: return false;
  }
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
  if (request.kind === 'plan' || request.kind === 'question' || request.kind === 'mode') return { kind: 'interaction' };
  const identity = mcpIdentity(request, provider);
  if (identity && matchesExternal(rules.externalTools, identity)) {
    return { kind: 'external', ...identity, read: isExternalRead(rules.externalRead, request, identity), services: serverServices(identity.server) };
  }
  if (isGhWrite(commandText(request))) return { kind: 'gh-write' };
  if (identity && /^iterm-mcp$/i.test(identity.server) && ITERM_READ_TOOLS.has(identity.tool)) return { kind: 'safe-read', what: 'iterm' };
  if (identity) return { kind: 'action', what: 'mcp' };
  if (QUIET[provider].has(request.name)) return { kind: 'quiet' };
  if (isShellRequest(request.name, provider) && isReadOnlyShell(shellCommand(request))) return { kind: 'safe-read', what: 'shell' };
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
