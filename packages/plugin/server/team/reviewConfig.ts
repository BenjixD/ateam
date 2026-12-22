// The patterns `agent-teams review-level` sorts a diff's files by: one config file per team (review-level.json, in the team's folder
// beside PROJECT.md), and a built-in default for a team that has none. reviewLevel.ts decides from them; anything this file cannot
// read or validate is never guessed at: the caller gets an error and answers `both`.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { teamsDir } from '../shared';
import { TeamStore } from './store';
import { teamOf } from '../adopt/state';

export const REVIEW_CONFIG_FILE = 'review-level.json';

export interface ReviewConfig {
  /** A change of at most this many lines of code (not tests, not documentation) can be `one`. */
  lineLimit: number;
  /** Documentation: a diff of only these is `none`. */
  docs: string[];
  /** Tests: allowed in a small change, and their lines are not counted. */
  tests: string[];
  /** Code that may be `one`. A file that is none of the lists here is `both`. */
  lowRisk: string[];
  /** Files that always need both reviewers, on top of the built-in sensitive list. */
  alwaysBoth: string[];
}

export const DEFAULT_REVIEW_CONFIG: ReviewConfig = {
  lineLimit: 100,
  docs: ['*.md', '*.mdx', '*.rst', 'docs/**/*.txt', 'README', 'README.*', 'CHANGELOG', 'CHANGELOG.*', 'LICENSE', 'LICENSE.*'],
  tests: ['test/', 'tests/', '__tests__/', '*.test.*', '*.spec.*', '*_test.*'],
  lowRisk: [],
  alwaysBoth: [],
};

/**
 * Words in a path that always need both reviewers, in every config: a config can add to them and never remove one. The first line is
 * what any project guards; the rest is this tool's own gate, config, consent and standing-rule code, which a team's file must not be
 * able to lower.
 */
export const SENSITIVE_WORDS = [
  'auth', 'permission', 'policy', 'consent', 'secret', 'token', 'crypto', 'payment', 'billing', 'migration', 'deploy', 'credential', 'password', 'security', 'privacy', 'approv', 'merge', 'signin', 'login',
  'rule', 'instruction', 'reviewlevel', 'review-level', 'reviewconfig', 'prompt', 'briefcheck', 'typedtimeline', 'confirm', 'explicit', 'shellcommands', 'prreview', 'amend', 'identity', 'gate', 'grant', 'ownpaths', 'destination', 'allowed', 'charter', 'packrules',
  'tasktools', 'taskservice', 'rolekind', 'retire', 'adopt', 'budget',
];

/** Paths that always need both reviewers, in every config: CI, lockfiles, secrets, infrastructure, and the files that tell an agent what to do. */
export const SENSITIVE_PATHS = [
  '.github/', '.gitlab-ci*', '.circleci/', 'Jenkinsfile*', 'azure-pipelines*', 'Dockerfile*', 'docker-compose*', 'terraform/', '*.tf', 'infra/',
  '*.lock', 'package-lock.json', 'npm-shrinkwrap.json', 'pnpm-lock.yaml', 'bun.lock*', 'go.sum', '.env*', '*.pem', '*.key', 'CODEOWNERS',
  '**/server/team/tools.ts', 'agents/', 'skills/', 'templates/', 'pack/', 'aoo/', '.claude/', '.opencode/', '.cursor/', 'AGENTS*', 'CLAUDE*', 'GEMINI*', 'SKILL.md', '*.mdc', '.cursorrules', '.windsurfrules', '*instructions*',
];

const MAX_LINE_LIMIT = 1000;
/** Only prose is documentation, whatever a docs pattern says: a known prose extension, or one of the usual extensionless names (README, LICENSE; never Makefile or another build file). */
const DOC_FILE = /(?:^|\/)(?:(?:readme|license|licence|changelog|changes|history|notice|authors|contributors|contributing|copying|overview)|[^/]+\.(?:md|mdx|markdown|rst|txt|adoc|asciidoc|org))$/i;
/** A test needs test-path evidence beyond a test pattern: a test folder or a test file name. A general source glob in `tests` does not exempt production code. */
const TEST_PATH = /(?:^|\/)(?:tests?|__tests__|specs?|e2e|__mocks__|fixtures?|testdata|testing)\/|(?:^|\/)[^/]*(?:\.|_|-)(?:test|spec)(?:\.|_|-)[^/]*$|(?:^|\/)test_[^/]*$/i;
const KEYS = ['lineLimit', 'docs', 'tests', 'lowRisk', 'alwaysBoth'] as const;

/** A glob over a path from the repository root: `*` within a segment, `**` across them, `?` one character. No slash: the file name, anywhere. A trailing slash: that folder, anywhere (or from the root when the pattern has another slash). Case does not matter. */
export function globToRegExp(pattern: string): RegExp {
  const folder = pattern.endsWith('/');
  const body = folder ? pattern.slice(0, -1) : pattern;
  let source = '';
  for (let i = 0; i < body.length; i++) {
    const char = body[i]!;
    if (char === '*' && body[i + 1] === '*') {
      if (body[i + 2] === '/') { source += '(?:.*/)?'; i += 2; } else { source += '.*'; i += 1; }
    } else if (char === '*') source += '[^/]*';
    else if (char === '?') source += '[^/]';
    else source += char.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`${body.includes('/') ? '^' : '(?:^|.*/)'}${source}${folder ? '/.*$' : '$'}`, 'i');
}

function list(value: unknown, key: string): string[] {
  if (!Array.isArray(value) || value.length > 500) throw new Error(`"${key}" must be a list of at most 500 patterns`);
  return value.map(entry => {
    if (typeof entry !== 'string' || !entry.trim() || entry.length > 200) throw new Error(`"${key}" holds a pattern that is not a short, non-empty string`);
    const pattern = entry.trim();
    if (pattern.startsWith('/') || pattern.startsWith('./') || pattern.includes('..')) throw new Error(`"${key}": "${pattern}" must be a path from the repository root, without a leading / or ./ or ..`);
    if (!/[^*?/]/.test(pattern)) throw new Error(`"${key}": "${pattern}" would match every file`);
    if (/^(?:\*\*\/)?\*\.\*$/.test(pattern) || /^(?:\*\*\/)?\*\.\*\*?$/.test(pattern)) throw new Error(`"${key}": "${pattern}" would match every file with an extension`);
    if ((pattern.match(/\*\*/g) ?? []).length > 4) throw new Error(`"${key}": "${pattern}" has more than four ** (it would take too long to match)`);
    return pattern;
  });
}

/** The config in `text`, or the first thing wrong with it: unknown keys, wrong types and a limit outside 1..1000 are all refused. Absent keys keep the built-in default. */
export function parseReviewConfig(text: string): { config: ReviewConfig } | { error: string } {
  try {
    const raw: unknown = JSON.parse(text);
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('the file must hold one JSON object');
    const object = raw as Record<string, unknown>;
    const unknown = Object.keys(object).find(key => !(KEYS as readonly string[]).includes(key));
    if (unknown) throw new Error(`unknown key "${unknown}" (known: ${KEYS.join(', ')})`);
    const limit = object.lineLimit ?? DEFAULT_REVIEW_CONFIG.lineLimit;
    if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > MAX_LINE_LIMIT) throw new Error(`"lineLimit" must be a whole number from 1 to ${MAX_LINE_LIMIT}`);
    return {
      config: {
        lineLimit: limit,
        docs: 'docs' in object ? list(object.docs, 'docs') : DEFAULT_REVIEW_CONFIG.docs,
        tests: 'tests' in object ? list(object.tests, 'tests') : DEFAULT_REVIEW_CONFIG.tests,
        lowRisk: 'lowRisk' in object ? list(object.lowRisk, 'lowRisk') : DEFAULT_REVIEW_CONFIG.lowRisk,
        alwaysBoth: 'alwaysBoth' in object ? list(object.alwaysBoth, 'alwaysBoth') : DEFAULT_REVIEW_CONFIG.alwaysBoth,
      },
    };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}

export type FileClass = 'sensitive' | 'doc' | 'test' | 'low' | 'other';

/**
 * Sorts a path: sensitive first (built-in words and paths, then the config's alwaysBoth), then low-risk code (so a path a config
 * lists as code is never counted as zero lines by a test or docs pattern that also covers it), then documentation (prose files only), tests
 * (a test pattern plus a test folder or file name), and everything else.
 */
export function fileClassifier(config: ReviewConfig): (path: string) => FileClass {
  const compile = (patterns: string[]) => patterns.map(globToRegExp);
  const sensitive = compile(SENSITIVE_PATHS);
  const always = compile(config.alwaysBoth);
  const docs = compile(config.docs);
  const tests = compile(config.tests);
  const low = compile(config.lowRisk);
  const any = (patterns: RegExp[], path: string) => patterns.some(pattern => pattern.test(path));
  return path => {
    const lower = path.toLowerCase();
    const folders = path.split('/').slice(0, -1).map((_, n, parts) => parts.slice(0, n + 1).join('/'));
    if (SENSITIVE_WORDS.some(word => lower.includes(word)) || any(sensitive, path) || any(always, path) || folders.some(folder => any(always, folder))) return 'sensitive';
    if (any(low, path)) return 'low';
    if (any(docs, path)) return DOC_FILE.test(path) ? 'doc' : 'other';
    if (any(tests, path)) return TEST_PATH.test(path) ? 'test' : 'other';
    return 'other';
  };
}

export interface LoadedConfig {
  config: ReviewConfig;
  /** Where it came from, for the command's output. */
  source: string;
  /** Set when the config that should apply could not be read: the answer is `both`. */
  error?: string;
}

interface LoadOptions {
  /** `--config`: a file to use instead of the team's. */
  file?: string;
  /** `--team`: a team id (or the short form `agent-teams` prints). */
  team?: string;
  env?: NodeJS.ProcessEnv;
}

function readConfigFile(path: string, source: string): LoadedConfig {
  try {
    const parsed = parseReviewConfig(readFileSync(path, 'utf8'));
    if ('error' in parsed) return { config: DEFAULT_REVIEW_CONFIG, source, error: `${path}: ${parsed.error}` };
    return { config: parsed.config, source };
  } catch (error) {
    return { config: DEFAULT_REVIEW_CONFIG, source, error: `${path}: ${error instanceof Error ? error.message : String(error)}` };
  }
}

/**
 * The config to decide with. `--config` names a file (missing: an error). Otherwise the team's own `review-level.json`: the team
 * of `--team`, else the one whose orchestrator is this session ($OPENCODE_SESSION_ID), else the one this agent runs for
 * ($PASEO_AGENT_ID, which is how a coder finds its team). No team, or a team with no file: the built-in default. A named team
 * that does not exist, or a file that is there and invalid: an error.
 */
export function loadReviewConfig(options: LoadOptions = {}): LoadedConfig {
  const env = options.env ?? process.env;
  if (options.file) return readConfigFile(options.file, options.file);
  const store = new TeamStore(teamsDir(env));
  let id: string | undefined;
  if (options.team) {
    id = teamOf(store, options.team)?.id;
    if (!id) return { config: DEFAULT_REVIEW_CONFIG, source: `team ${options.team}`, error: `no team ${options.team}` };
  } else {
    const session = env.OPENCODE_SESSION_ID?.trim();
    const agent = env.PASEO_AGENT_ID?.trim();
    const found = (session || agent) ? store.list().filter(team => !team.endedAt && ((session && team.orchestrator?.sessionId === session) || (agent && (team.orchestrator?.agentId === agent || team.members?.some(member => member.agentId === agent))))) : [];
    if (found.length > 1) return { config: DEFAULT_REVIEW_CONFIG, source: 'the teams this session or agent belongs to', error: `this session or agent belongs to ${found.length} teams (${found.map(team => team.id.slice(0, 8)).join(', ')}): say which with --team` };
    id = found[0]?.id;
  }
  if (!id) return { config: DEFAULT_REVIEW_CONFIG, source: 'the built-in default (no team found)' };
  const path = join(store.folder(id), REVIEW_CONFIG_FILE);
  if (!existsSync(path)) return { config: DEFAULT_REVIEW_CONFIG, source: `the built-in default (team ${id.slice(0, 8)} has no ${REVIEW_CONFIG_FILE})` };
  return readConfigFile(path, path);
}
