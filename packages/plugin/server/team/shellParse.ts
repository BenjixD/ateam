// Reading a shell command the way a shell does, for the permission policy: the words of each simple command with quotes and escapes resolved, the
// program each one runs (by its basename, through `env`, `sudo` and the like, and inside `bash -c '...'`), and what a `gh` or `ateam` call does.
// Default-deny: a `gh` call is read-only only when it matches the short list below; anything else is a write, or unknown when what it does cannot be
// told from the text (an alias, a query read from a file, a flag nobody listed). Pure functions over the command text.

const MAX_DEPTH = 4;
const WRAPPERS = new Set(['env', 'command', 'exec', 'sudo', 'time', 'nohup', 'builtin', 'nice', 'xargs', 'timeout', 'setsid', 'stdbuf', 'caffeinate', 'watch']);
/** Programs that run a string as a shell command line. */
const SHELLS = new Set(['bash', 'sh', 'zsh', 'dash', 'ksh', 'fish', 'eval']);

/** One simple command: its words, unquoted. Operators (`;`, `&`, `|`, parentheses, backticks, newlines) outside quotes end a command. */
function lex(text: string): string[][] {
  const commands: string[][] = [[]];
  let word: string | null = null;
  let quote: string | null = null;
  const endWord = () => { if (word !== null) commands[commands.length - 1].push(word); word = null; };
  const endCommand = () => { endWord(); if (commands[commands.length - 1].length) commands.push([]); };
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quote === "'") { if (c === "'") quote = null; else word += c; continue; }
    if (quote === '"') {
      if (c === '"') quote = null;
      else if (c === '\\' && i + 1 < text.length && '"\\$`'.includes(text[i + 1])) word += text[++i];
      else word += c;
      continue;
    }
    if (c === '\\') { word = (word ?? '') + (text[++i] ?? ''); continue; }
    if (c === "'" || c === '"') { word ??= ''; quote = c; continue; }
    if (c === ' ' || c === '\t') { endWord(); continue; }
    if (';&|()`\n'.includes(c)) { endCommand(); continue; }
    word = (word ?? '') + c;
  }
  endCommand();
  return commands.filter(command => command.length);
}

/** The program a command runs (its basename) and the words after it, once variable assignments and wrappers (`env`, `sudo`, `xargs`...) are skipped. */
function programOf(words: readonly string[]): { program: string; args: string[] } | undefined {
  let i = 0;
  while (i < words.length) {
    const word = words[i];
    if (/^[A-Za-z_]\w*=/.test(word)) { i++; continue; }
    const base = word.split('/').pop() ?? word;
    if (WRAPPERS.has(base)) {
      const gh = words.findIndex((w, at) => at > i && w.split('/').pop() === 'gh');
      if (gh >= 0) return { program: 'gh', args: words.slice(gh + 1) };
      i++; while (i < words.length && (words[i].startsWith('-') || /^\d+(?:\.\d+)?[smhd]?$/.test(words[i]))) i++; continue; }
    return { program: base, args: words.slice(i + 1) };
  }
  return undefined;
}

/** Every simple command in the text, also those inside a quoted string a shell would run (`bash -c '...'`, `eval "..."`), as `{ program, args }`. */
export function simpleCommands(text: string, depth = 0): Array<{ program: string; args: string[] }> {
  const found: Array<{ program: string; args: string[] }> = [];
  for (const words of lex(text)) {
    const run = programOf(words);
    if (!run) continue;
    found.push(run);
    if (SHELLS.has(run.program) && depth < MAX_DEPTH) for (const word of run.args) if (/\s/.test(word)) found.push(...simpleCommands(word, depth + 1));
  }
  return found;
}

/** What one `gh` call does. `read`: nothing outside is changed. `merge`/`write`: a merge, or any other change on GitHub. `unknown`: cannot be told from the text. */
export type GhEffect = 'read' | 'merge' | 'write' | 'unknown';

const GH_COMMANDS = new Set(['pr', 'issue', 'repo', 'api', 'run', 'workflow', 'release', 'gist', 'auth', 'browse', 'codespace', 'config', 'extension', 'label', 'org', 'project', 'search', 'secret', 'ssh-key', 'gpg-key', 'status', 'variable', 'cache', 'completion', 'help', 'ruleset', 'attestation', 'alias', 'agent-task', 'copilot', 'preview', 'version']);

/** `gh <group> <verb>` that only read, plus what a coder does to its own pull request (create, edit, ready, checkout): not an outside action. */
const READ_VERBS: Record<string, readonly string[]> = {
  pr: ['view', 'list', 'diff', 'checks', 'status', 'create', 'edit', 'ready', 'checkout'],
  run: ['view', 'list', 'watch'],
  repo: ['view'],
  auth: ['status'],
  alias: ['list'],
  workflow: ['view', 'list'],
  release: ['view', 'list'],
  label: ['list'],
};

const MERGE_ENDPOINT = /^(?:\/?repos\/[\w.-]+\/[\w.-]+\/)?pulls\/\d+\/merge(?:-async)?$/;
const MERGE_MUTATION = /\b(?:mergePullRequest|enablePullRequestAutoMerge|addPullRequestToMergeQueue)\b/;

/** The flags of `gh api` that take a value, by their short and long names (a short one may carry its value attached: `-XPUT`), and those that do not. */
const API_VALUE_SHORT = new Set(['X', 'H', 'f', 'F', 'q', 't', 'p']);
const API_VALUE_LONG = new Set(['method', 'header', 'raw-field', 'field', 'input', 'jq', 'template', 'hostname', 'cache', 'preview']);
const API_BOOL = new Set(['--paginate', '--silent', '--include', '--slurp', '--verbose', '-i']);

function apiEffect(args: readonly string[]): GhEffect {
  let method: string | undefined;
  let body = false;
  let endpoint: string | undefined;
  const fields: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const word = args[i];
    let name: string | undefined;
    let value: string | undefined;
    if (word.startsWith('--')) {
      const eq = word.indexOf('=');
      name = (eq < 0 ? word : word.slice(0, eq)).slice(2);
      if (!API_VALUE_LONG.has(name)) { if (API_BOOL.has(word)) continue; return 'unknown'; }
      value = eq < 0 ? args[++i] : word.slice(eq + 1);
    } else if (word.startsWith('-') && word.length > 1) {
      name = word[1];
      if (!API_VALUE_SHORT.has(name)) { if (API_BOOL.has(word)) continue; return 'unknown'; }
      value = word.length > 2 ? word.slice(2).replace(/^=/, '') : args[++i];
    } else {
      endpoint ??= word;
      continue;
    }
    if (value === undefined) return 'unknown';
    if (name === 'X' || name === 'method') method = value.toUpperCase();
    else if (name === 'f' || name === 'F' || name === 'field' || name === 'raw-field') { body = true; fields.push(value); }
    else if (name === 'input') { body = true; fields.push(`@${value}`); }
  }
  if (!endpoint) return 'unknown';
  if (endpoint === 'graphql') {
    const text = fields.join('\n');
    if (fields.some(field => field.startsWith('@') || /^[^=]*=\s*[@$`]/.test(field) || /\$\(|`/.test(field))) return 'unknown';
    if (MERGE_MUTATION.test(text)) return 'merge';
    return /\bmutation\b/i.test(text) ? 'write' : 'read';
  }
  if (MERGE_ENDPOINT.test(endpoint) && (method === 'PUT' || method === 'POST')) return 'merge';
  if (method && method !== 'GET') return 'write';
  return body && method !== 'GET' ? 'write' : 'read';
}

/** What a `gh` call with these words after `gh` does. */
export function ghEffect(args: readonly string[]): GhEffect {
  const group = args[0];
  if (!group) return 'read';
  if (group.startsWith('-')) return ['--version', '--help', '-h'].includes(group) ? 'read' : 'unknown';
  if (!GH_COMMANDS.has(group)) return 'unknown';
  const verb = args[1];
  if (group === 'api') return apiEffect(args.slice(1));
  if (group === 'alias') return verb === 'list' ? 'read' : 'unknown';
  if (group === 'pr' && verb === 'merge') return 'merge';
  if (verb === undefined || verb.startsWith('-')) return args.some(a => a === '--help' || a === '-h') ? 'read' : 'write';
  return READ_VERBS[group]?.includes(verb) ? 'read' : 'write';
}

/** The effect of every `gh` call in the command, however it is spelled (a path, quotes, `env`, `bash -c '...'`). */
export function ghEffects(text: string): GhEffect[] {
  const calls = simpleCommands(text);
  const effects = calls.filter(command => command.program === 'gh').map(command => ghEffect(command.args));
  // A program named by a variable or by `$(which gh)` may be gh: what it runs is not in the text.
  if (calls.some(command => command.program.startsWith('$')) || /(?:\$\(|`)\s*(?:which|command\s+-v|type)\s+gh\b/.test(text)) effects.push('unknown');
  return effects;
}

const CLI_NAMES = /^(?:ateam|agent-teams)(?:\.[cm]?[jt]s)?$/;

/** The `ateam` / `agent-teams` subcommand words of every call in the command (by path, with node, bun or npx in front, or inside `bash -c`): `["pr-merge", "o/r", "5"]`, `["team", "approval", ...]`. */
export function cliCalls(text: string): string[][] {
  const calls: string[][] = [];
  for (const { program, args } of simpleCommands(text)) {
    const words = [program, ...args];
    const at = words.findIndex(word => CLI_NAMES.test(word.split('/').pop() ?? word));
    if (at >= 0) calls.push(words.slice(at + 1).filter(word => !word.startsWith('-')));
  }
  return calls;
}
