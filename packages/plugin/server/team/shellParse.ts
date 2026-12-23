// Reading a shell command the way a shell does, for the permission policy: the words of each simple command with quotes and escapes resolved, the
// program each one runs (by its basename, through `env`, `sudo` and the like, and inside `bash -c '...'`), and what a `gh` or `ateam` call does.
// Default-deny: a `gh` call is read-only only when it matches the short list below; anything else is a write, or unknown when what it does cannot be
// told from the text (an alias, a query read from a file, a flag nobody listed). Pure functions over the command text.

const MAX_DEPTH = 4;
const WRAPPERS = new Set(['env', 'command', 'exec', 'sudo', 'time', 'nohup', 'builtin', 'nice', 'xargs', 'timeout', 'setsid', 'stdbuf', 'caffeinate', 'watch']);
/** Programs that run a string as a shell command line. */
const SHELLS = new Set(['bash', 'sh', 'zsh', 'dash', 'ksh', 'fish', 'eval']);
/** The flags of a wrapper that take the next word as their value (`sudo -u runner bash`): that word is not the program. */
const WRAPPER_VALUE_FLAGS: Record<string, string[]> = {
  sudo: ['-u', '-g', '-C', '-h', '-p', '-D', '-r', '-t', '-U', '-R', '-T', '--user', '--group', '--host', '--prompt', '--chdir', '--role', '--type', '--other-user', '--chroot', '--close-from'],
  env: ['-u', '-C', '-S', '--unset', '--chdir', '--split-string'],
  nice: ['-n', '--adjustment'],
  xargs: ['-I', '-n', '-P', '-L', '-d', '-E', '-s', '-a', '--max-args', '--max-procs', '--delimiter', '--arg-file', '--max-lines', '--max-chars'],
  timeout: ['-s', '-k', '--signal', '--kill-after'],
  stdbuf: ['-i', '-o', '-e'],
  watch: ['-n', '-d', '--interval'],
};
/** Words that only introduce a command (`{ gh m; }`, `if gh m; then`, `! gh m`). */
const KEYWORDS = new Set(['{', '!', 'if', 'then', 'elif', 'else', 'do', 'while', 'until', 'coproc']);
/** What stands in for a command the text does not show (a program named by a variable, a shell run on a variable, a substitution that never closes). */
const DYNAMIC: { program: string; args: string[] } = { program: '$', args: [] };

/** The text of a `$(...)` that starts at `text[at]` (the `$`), up to its matching parenthesis; undefined when it never closes. */
function substitution(text: string, at: number): { inner: string; end: number } | undefined {
  let depth = 0;
  for (let i = at + 1; i < text.length; i++) {
    if (text[i] === '(') depth++;
    else if (text[i] === ')' && --depth === 0) return { inner: text.slice(at + 2, i), end: i };
  }
  return undefined;
}

/** Whether the newline at `at` is escaped by a backslash (a line continuation: the shell reads the two lines as one). */
function continued(text: string, at: number): boolean {
  let n = 0;
  while (at - 1 - n >= 0 && text[at - 1 - n] === '\\') n++;
  return n % 2 === 1;
}

/** Where the logical line (physical lines joined by a backslash-newline) that holds `at` starts. */
function logicalLineStart(text: string, at: number): number {
  let nl = text.lastIndexOf('\n', at - 1);
  while (nl > 0 && continued(text, nl)) nl = text.lastIndexOf('\n', nl - 1);
  return nl + 1;
}

/** Where the logical line that holds `at` ends: the index of its newline, or -1. */
function logicalLineEnd(text: string, at: number): number {
  let nl = text.indexOf('\n', at);
  while (nl >= 0 && continued(text, nl)) nl = text.indexOf('\n', nl + 1);
  return nl;
}

/** Programs whose standard input or argument is a script they run: a heredoc fed to one is code. */
const CODE_PROGRAMS = new Set([...SHELLS, 'source', '.', DYNAMIC.program]);
/** Stands in for a heredoc operator in the text handed on: a word of its own, so the command that carries it is still seen. */
const HEREDOC_MARK = '\u0001';

/**
 * Whether a heredoc whose command line is `segment` feeds a program that runs it: the carrying command is a shell (by its program, not by a word of its
 * arguments), or a later stage of its own pipeline is one (`| tee log | bash`, `|&`, `(cat <<EOF) | bash`). `segment` may end with the line that closes a group (`} | bash`).
 */
function feedsShell(segment: string): boolean {
  const { commands, piped } = lex(segment, true);
  const isCode = (at: number) => CODE_PROGRAMS.has(programOf(commands[at])?.program ?? '');
  return commands.some((words, k) => {
    if (!words.includes(HEREDOC_MARK)) return false;
    if (isCode(k)) return true;
    // The heredoc's own pipeline: later stages joined by `|`, and the closing of a group it sits in (`}`); anything else (`;`, `&&`, a newline) starts another pipeline.
    for (let at = k + 1; at < commands.length; at++) {
      if (piped[at]) { if (isCode(at)) return true; }
      else if (commands[at][0] !== '}') return false;
    }
    return false;
  });
}

/** Whether the last command of `partial` (a command line that stops inside a word, as before a `$(`) is a shell. */
function endsInShell(partial: string): boolean {
  const { commands } = lex(partial, true);
  const last = commands[commands.length - 1];
  return !!last && CODE_PROGRAMS.has(programOf(last)?.program ?? '');
}

/**
 * The text with its comments (`#` at the start of a word, outside quotes, up to the end of the line), heredoc bodies and terminator lines removed (`cat <<'EOF' ... EOF`, `<<-EOF`, also inside `$(...)` and backticks; a heredoc that never ends cannot be told: unknown), and the command lines inside
 * the `$(...)` and backticks of an unquoted heredoc's body, which a shell runs. A quoted delimiter makes the body literal, so an apostrophe in it opens no quote; unless the heredoc feeds a shell (`bash <<'EOF'`, `cat <<'EOF' | sh`), then the body is a script and is read as commands.
 */
function stripHeredocs(text: string, decide = true): { text: string; expansions: string[] } {
  if (!text.includes('<<') && !text.includes('#')) return { text, expansions: [] };
  type Mode = 'code' | 'arith' | 'dq' | 'sq' | 'bt';
  const modes: Mode[] = ['code'];
  // For each open level: where its command text starts, and whether it is inside the argument of a shell (`eval "$(cat <<'EOF'`): a heredoc there is code too.
  const starts: number[] = [0];
  const inShell: boolean[] = [false];
  const push = (mode: Mode, start: number, shell: boolean) => { modes.push(mode); starts.push(start); inShell.push(shell); };
  const pop = () => { modes.pop(); starts.pop(); inShell.pop(); };
  const enter = (mode: Mode, at: number, start: number) => {
    const frame = modes.length - 1;
    let code = frame;
    while (code > 0 && modes[code] === 'dq') code--;
    const lineStart = Math.max(logicalLineStart(text, at), starts[code]);
    push(mode, start, inShell[frame] || (decide && mode !== 'arith' && endsInShell(text.slice(lineStart, at))));
  };
  const expansions: string[] = [];
  let pending: Array<{ tag: string; dash: boolean; quoted: boolean; shell: boolean; segment: string }> = [];
  let out = '';
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    const mode = modes[modes.length - 1];
    if (mode === 'sq') { if (c === "'") pop(); out += c; continue; }
    if (c === '\\') { out += c + (text[i + 1] ?? ''); i++; continue; }
    if (mode === 'dq') {
      if (c === '"') pop();
      else if (c === '$' && text[i + 1] === '(') { enter(text[i + 2] === '(' ? 'arith' : 'code', i, i + 2); out += '$('; i++; continue; }
      else if (c === '`') enter('bt', i, i + 1);
      out += c;
      continue;
    }
    if (c === "'" && mode !== 'arith') push('sq', i, inShell[inShell.length - 1]);
    else if (c === '"') push('dq', i, inShell[inShell.length - 1]);
    else if (c === '`') { if (mode === 'bt') pop(); else enter('bt', i, i + 1); }
    else if (c === '#' && mode !== 'arith' && /^[\s;&|(]?$/.test(out.slice(-1))) {
      const end = text.indexOf('\n', i);
      i = (end < 0 ? text.length : end) - 1;
      continue;
    } else if (c === '(') enter(mode === 'arith' ? 'arith' : 'code', i, i + 1);
    else if (c === ')') { if (modes.length > 1 && (mode === 'code' || mode === 'arith')) pop(); }
    else if (c === '<' && text[i + 1] === '<' && mode !== 'arith') {
      if (text[i + 2] === '<') { out += '<<<'; i += 2; continue; }
      let j = i + 2;
      const dash = text[j] === '-';
      if (dash) j++;
      while (text[j] === ' ' || text[j] === '\t') j++;
      let tag = '';
      let quoted = false;
      while (j < text.length && !/[\s;&|()<>]/.test(text[j])) {
        if (text[j] === "'" || text[j] === '"') { quoted = true; j++; continue; }
        if (text[j] === '\\') { quoted = true; j++; }
        tag += text[j++] ?? '';
      }
      const lineAt = Math.max(logicalLineStart(text, i), starts[starts.length - 1]);
      const lineEnd = logicalLineEnd(text, i);
      if (tag) pending.push({ tag, dash, quoted, shell: inShell[inShell.length - 1], segment: text.slice(lineAt, lineEnd < 0 ? text.length : lineEnd) });
      out += ` ${HEREDOC_MARK} `;
      i = j - 1;
      continue;
    } else if (c === '\n' && pending.length) {
      out += c;
      let pos = i + 1;
      for (const heredoc of pending) {
        let body = '';
        let closed = false;
        while (pos < text.length) {
          const end = text.indexOf('\n', pos);
          const line = text.slice(pos, end < 0 ? text.length : end);
          pos = end < 0 ? text.length : end + 1;
          if ((heredoc.dash ? line.replace(/^\t+/, '') : line) === heredoc.tag) { closed = true; break; }
          body += line + '\n';
        }
        if (!closed) expansions.push('$');
        const closer = /^[ \t]*[})][^\n]*/.exec(text.slice(pos))?.[0] ?? '';
        if (heredoc.shell || (decide && feedsShell(`${heredoc.segment}; ${closer}`))) expansions.push(body);
        else if (!heredoc.quoted) {
          for (let k = 0; k < body.length; k++) {
            if (body[k] === '$' && body[k + 1] === '(') { const found = substitution(body, k); if (found) { expansions.push(found.inner); k = found.end; } else expansions.push('$'); }
            else if (body[k] === '`') { const end = body.indexOf('`', k + 1); if (end > 0) { expansions.push(body.slice(k + 1, end)); k = end; } else expansions.push('$'); }
          }
        }
      }
      pending = [];
      i = pos - 1;
      continue;
    }
    out += c;
  }
  return { text: out, expansions };
}

/**
 * The simple commands of the text, their words unquoted (operators `;`, `&`, `|`, parentheses, backticks and newlines outside quotes end a command), and the
 * command lines inside `$(...)` and backticks within double quotes, which a shell runs before the word is used. `dynamic` is set when one of them never closes.
 */
function lex(source: string, keepMarks = false): { commands: string[][]; piped: boolean[]; nested: string[]; dynamic: boolean } {
  const { text, expansions } = stripHeredocs(source, !keepMarks);
  const commands: string[][] = [[]];
  // piped[k]: command k is the right side of a `|`.
  const piped: boolean[] = [false];
  const nested: string[] = [...expansions];
  let dynamic = false;
  let word: string | null = null;
  let quote: string | null = null;
  const endWord = () => { if (word !== null && (keepMarks || word !== HEREDOC_MARK)) commands[commands.length - 1].push(word); word = null; };
  const endCommand = (op = '') => { endWord(); if (commands[commands.length - 1].length) { commands.push([]); piped.push(op === '|'); } else if (op === '|') piped[piped.length - 1] = true; };
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quote === "'") { if (c === "'") quote = null; else word += c; continue; }
    if (quote === '"') {
      if (c === '"') quote = null;
      else if (c === '\\' && text[i + 1] === '\n') i++;
      else if (c === '\\' && i + 1 < text.length && '"\\$`'.includes(text[i + 1])) word += text[++i];
      else if (c === '$' && text[i + 1] === '(') {
        const found = substitution(text, i);
        if (found) { nested.push(found.inner); i = found.end; word += '$()'; } else { dynamic = true; word += c; }
      } else if (c === '`') {
        const end = text.indexOf('`', i + 1);
        if (end > 0) { nested.push(text.slice(i + 1, end)); i = end; word += '$()'; } else { dynamic = true; word += c; }
      } else word += c;
      continue;
    }
    if (c === '\\') { if (text[i + 1] === '\n') i++; else word = (word ?? '') + (text[++i] ?? ''); continue; }
    if (c === "'" || c === '"') { word ??= ''; quote = c; continue; }
    if (c === ' ' || c === '\t') { endWord(); continue; }
    if (c === '|' && text[i + 1] === '|') { endCommand(); i++; continue; }
    if (';&|()`\n'.includes(c)) { endCommand(c); continue; }
    word = (word ?? '') + c;
  }
  if (quote) dynamic = true;
  endCommand();
  return { commands: commands.filter(command => command.length), piped: piped.filter((_, k) => commands[k].length), nested, dynamic };
}

/** The program a command runs (its basename) and the words after it, once variable assignments and wrappers (`env`, `sudo`, `xargs`...) are skipped. */
function programOf(words: readonly string[]): { program: string; args: string[] } | undefined {
  let i = 0;
  while (i < words.length) {
    const word = words[i];
    if (/^[A-Za-z_]\w*=/.test(word) || KEYWORDS.has(word)) { i++; continue; }
    const base = word.split('/').pop() ?? word;
    if (WRAPPERS.has(base)) {
      const gh = words.findIndex((w, at) => at > i && w.split('/').pop() === 'gh');
      if (gh >= 0) return { program: 'gh', args: words.slice(gh + 1) };
      const valued = WRAPPER_VALUE_FLAGS[base] ?? [];
      i++;
      while (i < words.length && (words[i].startsWith('-') || /^\d+(?:\.\d+)?[smhd]?$/.test(words[i]))) i += valued.includes(words[i]) ? 2 : 1;
      continue;
    }
    return { program: base, args: words.slice(i + 1) };
  }
  return undefined;
}

/**
 * Every simple command in the text, also those inside a quoted string a shell would run (`bash -c '...'`, `eval "..."`) and inside `$(...)` or backticks
 * within double quotes, as `{ program, args }`. A shell run on a word that is a variable or a substitution, or a substitution that never closes, comes back as
 * a program named `$`: it cannot be told.
 */
export function simpleCommands(text: string, depth = 0): Array<{ program: string; args: string[] }> {
  const found: Array<{ program: string; args: string[] }> = [];
  const { commands, nested, dynamic } = lex(text);
  if (dynamic || (nested.length && depth >= MAX_DEPTH)) found.push(DYNAMIC);
  if (depth < MAX_DEPTH) for (const inner of nested) found.push(...simpleCommands(inner, depth + 1));
  for (const words of commands) {
    const run = programOf(words);
    if (!run) continue;
    found.push(run);
    // `gh` as a later word (`ssh host gh m`, a title: `Run command: gh pr review 3`): what follows it is read as its call.
    const later = SHELLS.has(run.program) || run.program === 'gh' ? -1 : run.args.findIndex(word => word.split('/').pop() === 'gh');
    if (later >= 0) found.push({ program: 'gh', args: run.args.slice(later + 1) });
    if (SHELLS.has(run.program)) {
      if (depth >= MAX_DEPTH || run.args.some(word => /[$`]/.test(word) && !/\s/.test(word.replace(/\$\(\)/g, '')))) found.push(DYNAMIC);
      else if (run.args.some(word => /\s/.test(word))) for (const word of run.args) { if (/\s/.test(word)) found.push(...simpleCommands(word, depth + 1)); }
      // A command line handed over as separate words (an argv list, `bash -c gh pr view`): the shell runs the first word after the flags.
      else found.push(...simpleCommands(run.args.filter(word => !word.startsWith('-')).join(' '), depth + 1));
    }
  }
  return found;
}

/** What one `gh` call does. `read`: nothing outside is changed. `merge`/`write`: a merge, or any other change on GitHub. `unknown`: cannot be told from the text. */
export type GhEffect = 'read' | 'merge' | 'write' | 'unknown';

const GH_COMMANDS = new Set(['pr', 'issue', 'repo', 'api', 'run', 'workflow', 'release', 'gist', 'auth', 'browse', 'codespace', 'config', 'extension', 'label', 'org', 'project', 'search', 'secret', 'ssh-key', 'gpg-key', 'status', 'variable', 'cache', 'completion', 'help', 'ruleset', 'attestation', 'alias', 'agent-task', 'copilot', 'preview', 'version']);

/** `gh <group> <verb>` that only read, plus what a coder does to its own pull request (create, edit, ready, checkout): not an outside action. */
const READ_VERBS: Record<string, readonly string[]> = {
  pr: ['view', 'list', 'diff', 'checks', 'status', 'create', 'edit', 'ready', 'checkout'],
  issue: ['view', 'list', 'status'],
  run: ['view', 'list', 'watch'],
  repo: ['view'],
  auth: ['status'],
  alias: ['list'],
  workflow: ['view', 'list'],
  release: ['view', 'list'],
  label: ['list'],
};

/** The merge endpoints; the owner, name and number may be a variable or a substitution (the text does not show them), which is still a merge. */
const MERGE_ENDPOINT = /^(?:\/?repos\/[^/]+\/[^/]+\/)?pulls\/[^/]+\/merge(?:-async)?$/;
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
  if (method && /[$`]/.test(method)) return 'unknown';
  if (/[$`]/.test(endpoint) && (body || (method && method !== 'GET'))) return 'unknown';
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

const REPO_SHAPE = /^[\w.-]+\/[\w.-]+$/;
/** The flags whose value is a comment, title, field or header, never where the command goes. */
const VALUE_FLAGS = new Set(['-b', '--body', '-t', '--title', '-m', '--message', '-F', '--field', '-f', '--raw-field', '--notes', '--subject', '-H', '--header', '-q', '--jq', '--template', '-c', '--comment', '--body-file', '-a', '--assignee', '-l', '--label', '-r', '--reviewer', '--reason', '-M', '--milestone', '-B', '--base', '--head', '--input', '-X', '--method', '-p', '--preview']);

/**
 * The repositories a `gh` call names, as gh reads them after unquoting: every `-R`/`--repo` (`-R x`, `-R=x`, `-Rx`, `--repo=x`, `-dR x`), a pull request URL given as an
 * operand, and the `repos/<owner>/<name>/` start of an API endpoint. Nothing else: the value of another flag (a body that links somewhere) names no destination, and a
 * word that starts with `-` is a flag, whatever is attached to it. A repo flag whose value is not `owner/name` (a variable, a substitution) is an empty string: unreadable.
 */
export function ghRepos(args: readonly string[]): string[] {
  const repos: string[] = [];
  let endpointSeen = false;
  for (let i = 0; i < args.length; i++) {
    const word = args[i];
    if (VALUE_FLAGS.has(word)) { i++; continue; }
    if (word.startsWith('-')) {
      const long = /^--repo(?:=(.*))?$/.exec(word);
      const short = long ? null : /^-[A-Za-z]*R(?:=?(.*))?$/.exec(word);
      if (!long && !short) continue;
      const value = (long ? long[1] : short![1]) || args[++i] || '';
      repos.push(REPO_SHAPE.test(value) ? value : '');
      continue;
    }
    if (args[0] === 'api') {
      if (i === 0 || endpointSeen) continue;
      endpointSeen = true;
      const match = /^\/?repos\/([\w.-]+\/[\w.-]+)\//.exec(word);
      if (match) repos.push(match[1]);
      else if (/^\/?repos\//.test(word)) repos.push('');
      continue;
    }
    for (const match of word.matchAll(/github\.com\/([\w.-]+\/[\w.-]+)\/(?:pull|issues)\//g)) repos.push(match[1]);
  }
  return repos;
}

/** Every merge or other write the command runs, each with the repositories it names: a `gh` call that merges or writes, or an `ateam pr-merge`. Read over the same words as the effect. */
export function writeCalls(text: string): Array<{ repos: string[]; merge: boolean }> {
  const calls: Array<{ repos: string[]; merge: boolean }> = [];
  for (const { program, args } of simpleCommands(text)) {
    if (program !== 'gh') continue;
    const effect = ghEffect(args);
    if (effect === 'merge' || effect === 'write') calls.push({ repos: ghRepos(args), merge: effect === 'merge' });
  }
  for (const words of cliCalls(text)) {
    const at = words.indexOf('pr-merge');
    if (at >= 0) calls.push({ repos: [REPO_SHAPE.test(words[at + 1] ?? '') ? words[at + 1] : ''], merge: true });
  }
  return calls;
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
