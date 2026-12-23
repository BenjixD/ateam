// Reading a shell command's text, for the permission policy (policy.ts): whether it only reads (git, gh, pwd, ls), and whether it
// posts to GitHub. Pure functions over the command text.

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

/**
 * `agent-teams templates show <name>` and `templates list`, each with `--templates <folder>` (the only flag that takes a value): they print a
 * template's text or the list and write nothing. `copy` writes a file, so it is not here, and neither is any other `agent-teams` command.
 */
function safeTemplates(words: string[]): boolean {
  if (words[1] !== 'templates' || (words[2] !== 'show' && words[2] !== 'list')) return false;
  const args = words.slice(3);
  const at = args.indexOf('--templates');
  if (at >= 0 && (at !== args.length - 2 || args[at + 1].startsWith('-'))) return false;
  const operands = at >= 0 ? args.slice(0, at) : args;
  return operands.every(word => !word.startsWith('-')) && operands.length === (words[2] === 'show' ? 1 : 0);
}

function matches(grammar: Grammar, args: readonly string[]): boolean {
  const operands = args.filter(a => !a.startsWith('-'));
  if (args.some(a => a.startsWith('-') && !grammar.flags.some(f => f.test(a)))) return false;
  if (operands.length === 0) return true;
  return typeof grammar.operands === 'function' ? grammar.operands(operands) : Boolean(grammar.operands);
}

/**
 * Whether a shell command only reads: one simple command, matched word by word against a grammar per allowed command (git status,
 * log with a built-in format, describe, rev-parse and a few more; gh pr view/diff/list/status/checks, gh run view/list, gh repo view; ateam (or agent-teams) templates show/list; pwd; ls). Every flag must be in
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
    case 'ateam':
    case 'agent-teams': return safeTemplates(words);
    case 'pwd': return words.length === 1;
    case 'ls': return words.slice(1).every(word => (word.startsWith('-') ? /^-[laRth1dF]+$/.test(word) : true));
    default: return false;
  }
}

const PS_FLAGS: readonly RegExp[] = [/^-[AafjlMrTuwxy]+$/, /^-[AafjlMrTuwxy]*[opU]$/];
const PGREP_FLAGS: readonly RegExp[] = [/^-[flaxinoqv]+$/, /^-[flaxinoqv]*[uPgtUG]$/];

/** `ps`: the flags above, each `-o`/`-p`/`-U` taking one value, and bare words only as pids or BSD letters without `e` (`ps eww` prints every process's environment, and so does `-e` in macOS legacy mode (COMMAND_MODE=legacy), so `-e` is left out; `-A` lists everything). */
function safePs(args: string[]): boolean {
  for (let i = 0; i < args.length; i++) {
    const word = args[i];
    if (word.startsWith('-')) {
      if (!PS_FLAGS.some(f => f.test(word))) return false;
      if (PS_FLAGS[1].test(word)) {
        i += 1;
        if (i >= args.length || args[i].startsWith('-')) return false;
      }
    } else if (!/^(?:\d[\d,]*|[AaxuwjlrTf]+)$/.test(word)) {
      return false;
    }
  }
  return true;
}

/**
 * Whether a command only lists processes: `ps` or `pgrep`, one simple command in plain words (no quotes, pipes, chaining,
 * redirection or substitution), with only the flags of those lists. Nothing here signals or changes a process, so it is allowed
 * for every member in every mode. `pgrep` stays off `-L` (it reads a pid file) and `ps` off `-k`, `-D` and the like.
 */
export function isProcessListing(text: string): boolean {
  const command = text.trim();
  if (!command || command.length > 500) return false;
  const words = command.split(/[ \t]+/);
  if (!words.every(word => SAFE_WORD.test(word))) return false;
  if (words[0] === 'ps') return safePs(words.slice(1));
  if (words[0] === 'pgrep') return words.length > 1 && matches({ flags: PGREP_FLAGS, operands: true }, words.slice(1));
  return false;
}

const GH_FLAGS = String.raw`(?:\s+-{1,2}[\w-]+(?:[=\s]+[^\s-]\S*)?)*`;
const GH_COMMENT = new RegExp(String.raw`\bgh${GH_FLAGS}\s+pr${GH_FLAGS}\s+(?:comment|review)\b`);
const GH_MERGE = new RegExp(String.raw`\bgh${GH_FLAGS}\s+pr${GH_FLAGS}\s+merge\b`);
const GH_ISSUE = new RegExp(String.raw`\bgh${GH_FLAGS}\s+issue\b`);
const GH_API = /\bgh\s+api\b([^\n;|&]*)/g;

/** `ateam pr-merge` / `agent-teams pr-merge`: the helper that runs `gh pr merge` and, when GitHub refuses because the PR is in a stack, the merge-async endpoint. */
const PR_MERGE_HELPER = /(?:^|[\s;&|(`'"])(?:ateam|agent-teams)\s+pr-merge\b/;
/** The method gh uses for an `api` call: `-X` and `--method` are one flag, so the last one given wins. */
const lastMethod = (args: string): string | undefined => [...args.matchAll(/(?:^|\s)(?:-X|--method)[=\s]*['"]?([A-Za-z]+)/g)].pop()?.[1]?.toUpperCase();

/** `gh api` that merges: PUT (or POST) on `.../pulls/<n>/merge` or `.../merge-async`. */
const MERGE_ENDPOINT = /\bpulls\/\d+\/merge(?:-async)?\b/;

/** Whether a command merges a pull request (`gh pr merge`, `ateam pr-merge`, a PUT on the merge or merge-async endpoint, also inside `bash -c '...'`). */
export function isGhMerge(text: string): boolean {
  if (GH_MERGE.test(text) || PR_MERGE_HELPER.test(text)) return true;
  for (const match of text.matchAll(GH_API)) {
    if (MERGE_ENDPOINT.test(match[1]) && ['PUT', 'POST'].includes(lastMethod(match[1]) ?? '')) return true;
    if (/\bgraphql\b/.test(match[1]) && /\bmutation\b/i.test(text) && MERGE_MUTATION.test(text)) return true;
  }
  return false;
}

/** The GraphQL mutations that merge a pull request, queue it or turn on auto-merge: a merge, whatever the command that runs them. */
const MERGE_MUTATION = /\b(?:mergePullRequest|enablePullRequestAutoMerge|addPullRequestToMergeQueue)\b/;

/**
 * `ateam team approval <team> <mode>`: the command that sets a running team's mode (the sidebar's modal runs it). Only the user changes the mode; nothing a member runs may.
 * The command is read under any spelling that reaches it: a bare or path-qualified `ateam` / `agent-teams`, the CLI's own script run with node, or the RPC it calls.
 */
const APPROVAL_COMMAND = /\b(?:ateam|agent-teams)(?:\.[cm]?[jt]s)?\b[^;&|\n]*?\bteam['"]?\s+['"]?approval\b/;
export const isApprovalChange = (text: string): boolean => APPROVAL_COMMAND.test(text) || (/\binvokePluginRpc\b/.test(text) && /\bteam\.approval\b/.test(text));

/**
 * Whether a `gh api graphql` call takes its query from somewhere the command text does not show (`--input`, a field that reads a file, a variable or a substitution):
 * what it runs, a read or a merge, cannot be told, so it is treated as an unknown write that no consent covers.
 */
export function isUndeterminedGraphql(text: string): boolean {
  for (const match of text.matchAll(GH_API)) if (/\bgraphql\b/.test(match[1]) && /(?:--input\b|=\s*['"]?[@$`])/.test(match[1])) return true;
  return false;
}

/** `gh alias set|import`: gives a verb a new meaning in gh's own config (`gh alias set m 'pr merge'`, then `gh m 5`), so a later command no longer says what it does. Treated as an unknown write. */
export const isGhAlias = (text: string): boolean => /\bgh\b[^;&|\n]*?\balias\s+(?:set|import)\b/.test(text);

/** The commands `gh` itself has. Any other word after `gh` is an alias (or an extension): what it runs is in gh's config, not in the command text. */
const GH_COMMANDS = new Set(['pr', 'issue', 'repo', 'api', 'run', 'workflow', 'release', 'gist', 'auth', 'browse', 'codespace', 'config', 'extension', 'label', 'org', 'project', 'search', 'secret', 'ssh-key', 'gpg-key', 'status', 'variable', 'cache', 'completion', 'help', 'ruleset', 'attestation', 'alias', 'agent-task', 'copilot', 'preview', 'version']);
/** Whether `gh` is run with a word that is not one of its commands (`gh m 5` after `gh alias set m 'pr merge'`): an alias can run a merge or a post, so it is an unknown write. */
export function hasUnknownGhVerb(text: string): boolean {
  for (const match of text.matchAll(/(?:^|[;&|(`'"]\s*)gh\s+((?:-\S+\s+)*)([A-Za-z][\w-]*)/g)) if (!GH_COMMANDS.has(match[2])) return true;
  return false;
}

/** A `gh` command whose effect the command text does not show: a GraphQL query from elsewhere, an alias being defined, an alias being run. No consent covers it. */
export const isOpaqueGh = (text: string): boolean => isUndeterminedGraphql(text) || isGhAlias(text) || hasUnknownGhVerb(text);

const REPO_SHAPE = /^[\w.-]+\/[\w.-]+$/;
/**
 * The values of every `-R` / `--repo` in a command, as gh's flag parser reads them: `--repo x`, `--repo=x`, `-R x`, `-R=x`, `-Rx`, and `-R` at the end of a cluster of
 * short flags (`-dR x`). A value that is not `owner/name` (a variable, a quoted space) comes back as an empty string: the repository cannot be told.
 */
function repoFlagValues(text: string): string[] {
  const words = text.trim().split(/\s+/);
  const values: string[] = [];
  for (let i = 0; i < words.length; i++) {
    const long = /^--repo(?:=(.*))?$/.exec(words[i]);
    const short = long ? null : /^-[A-Za-z]*R(?:=?(.*))?$/.exec(words[i]);
    const inline = long ? long[1] : short ? short[1] : undefined;
    if (!long && !short) continue;
    const raw = (inline ? inline : words[++i] ?? '').replace(/^['"]|['"]$/g, '');
    values.push(REPO_SHAPE.test(raw) ? raw : '');
  }
  return values;
}

/**
 * The repository (`owner/name`) a `gh` or `ateam pr-merge` command names (`-R`, `--repo`, a PR URL, a `repos/<o>/<r>/` API path), or undefined when it names none
 * (the repository of the working directory) or names more than one (`-R o/r --repo evil/x`, a PR URL of another repository than `-R`): gh uses only one of them,
 * so the command is not read as going to the one that happens to come first.
 */
export function ghRepoOf(line: string): string | undefined {
  // Only the part of the line that merges or writes names its destination: an `echo -R o/r;` before it does not.
  const command = line.split(/[&|;\n`(){}]|\$\(/).find(part => isGhMerge(part) || isGhWrite(part));
  if (command === undefined) return undefined;
  // What a comment, title or field says is not where the command goes: those values are dropped before the destination is read.
  const text = command.replace(/(?:^|\s)(?:-b|--body|-t|--title|-m|--message|-F|--field|-f|--raw-field|--notes|--subject)(?:=|\s+)(?:"(?:[^"\\]|\\.)*"|'[^']*'|\S+)/g, ' ');
  const flagged = repoFlagValues(text);
  if (flagged.includes('')) return undefined;
  const named = [
    ...flagged,
    ...[...text.matchAll(/github\.com\/([\w.-]+\/[\w.-]+)\/pull\//g)].map(m => m[1]),
    ...[...text.matchAll(/\brepos\/([\w.-]+\/[\w.-]+)\//g)].map(m => m[1]),
    ...[...text.matchAll(/\bpr-merge\s+(?:--[\w-]+\s+)*([\w.-]+\/[\w.-]+)\b/g)].map(m => m[1]),
  ];
  return new Set(named.map(repo => repo.toLowerCase())).size === 1 ? named[0] : undefined;
}

/** Whether one shell line runs more than one merge or GitHub write (`gh pr merge 5 && gh pr comment 5`, two merges of different repositories): a consent or a repository covers one action, not a chain. */
export function isCompoundGh(text: string): boolean {
  return text.split(/[&|;\n`(){}]|\$\(/).filter(part => isGhMerge(part) || isGhWrite(part)).length > 1;
}

/**
 * Whether a command posts to GitHub: `gh pr comment|review`, `gh issue ...`, or `gh api` with a method
 * other than GET or with fields (`graphql` only when it is a mutation). The match is over the text, so it also sees `bash -c '...'`. A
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
    const method = lastMethod(args);
    if (method && method !== 'GET') return true;
    if (/(?:^|\s)(?:-f|-F|--field|--raw-field|--input)\b/.test(args) && method !== 'GET') return true;
  }
  return false;
}
