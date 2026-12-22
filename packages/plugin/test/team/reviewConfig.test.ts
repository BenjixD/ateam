import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { teamIdForSession } from '../../server/adopt/ids';
import { DEFAULT_REVIEW_CONFIG, globToRegExp, loadReviewConfig, parseReviewConfig, REVIEW_CONFIG_FILE, SENSITIVE_WORDS, type ReviewConfig } from '../../server/team/reviewConfig';
import { describeReviewLevel, parseDiff, reviewLevel } from '../../server/team/reviewLevel';

const patch = (path: string, added: number, removed = 0): string =>
  `diff --git a/${path} b/${path}\nindex 1..2 100644\n--- a/${path}\n+++ b/${path}\n@@ -1,${removed} +1,${added} @@\n${'-x\n'.repeat(removed)}${'+y\n'.repeat(added)}`;
const withConfig = (config: ReviewConfig, ...parts: string[]) => reviewLevel(parseDiff(parts.join('')), config).level;
const byDefault = (...parts: string[]) => withConfig(DEFAULT_REVIEW_CONFIG, ...parts);
/** This team's own config, as the team folder holds it. */
const TEAM_FILE = (parseReviewConfig(readFileSync(join(__dirname, 'reviewLevel.team.json'), 'utf8')) as { config: ReviewConfig }).config;
const config = (over: Partial<ReviewConfig>): ReviewConfig => ({ ...DEFAULT_REVIEW_CONFIG, ...over });

describe('G19 C7: the built-in default config', () => {
  test('none: common documentation only', () => {
    expect(byDefault(patch('README.md', 9), patch('docs/guide/setup.md', 40), patch('CHANGELOG', 2), patch('notes/plan.rst', 3))).toBe('none');
  });

  test('one: tests only, whatever their size (they are allowed and not counted), with or without documentation', () => {
    expect(byDefault(patch('src/a.test.ts', 400))).toBe('one');
    expect(byDefault(patch('test/a.ts', 400), patch('tests/b.py', 5), patch('pkg/__tests__/c.js', 5), patch('x/a_test.go', 5), patch('src/a.spec.ts', 5), patch('README.md', 5))).toBe('one');
  });

  test('both: any code, because the default has no low-risk code: everything else needs both reviewers', () => {
    expect(byDefault(patch('src/util.ts', 1))).toBe('both');
    expect(byDefault(patch('src/util.ts', 1), patch('README.md', 1), patch('src/util.test.ts', 1))).toBe('both');
    expect(byDefault(patch('package.json', 1))).toBe('both');
  });

  test.each([
    'src/auth/login.ts', 'src/permissions.ts', 'src/policy.ts', 'src/consent.ts', 'src/secrets.ts', 'src/tokenizer.ts', 'src/crypto.ts', 'src/payments.ts',
    'db/migrations/001.sql', 'scripts/deploy.sh', 'src/merge.ts', 'src/approval.ts',
    '.github/workflows/ci.yml', '.gitlab-ci.yml', '.circleci/config.yml', 'Dockerfile', 'package-lock.json', 'yarn.lock', 'pnpm-lock.yaml', 'Cargo.lock', 'go.sum', '.env.production',
    'agents/a.md', 'skills/x/SKILL.md', 'AGENTS.md', 'CLAUDE.md', '.claude/settings.json',
  ])('both: %s is sensitive, even as a one-line change', path => {
    expect(byDefault(patch(path, 1))).toBe('both');
    expect(byDefault(patch('README.md', 1), patch(path, 1))).toBe('both');
  });

  test('both: sensitive words also hold for documentation and for tests', () => {
    expect(byDefault(patch('docs/migration-guide.md', 1))).toBe('both');
    expect(byDefault(patch('test/auth.test.ts', 1))).toBe('both');
  });

  test('every sensitive word forces both when it is in a path, in any case', () => {
    for (const word of SENSITIVE_WORDS) {
      expect(byDefault(patch(`src/${word}.ts`, 1))).toBe('both');
      expect(byDefault(patch(`docs/${word.toUpperCase()}.md`, 1))).toBe('both');
    }
  });

  test('the default config printed by the command is the default config, and parses', () => {
    expect(parseReviewConfig(JSON.stringify(DEFAULT_REVIEW_CONFIG))).toEqual({ config: DEFAULT_REVIEW_CONFIG });
  });
});

describe('G19 C7: a team config', () => {
  const team = config({ lineLimit: 10, docs: ['docs/'], tests: ['spec/'], lowRisk: ['src/ui/**/*.ts', 'lib/*.js'], alwaysBoth: ['src/ui/legacy/'] });

  test('the line limit is the config\'s, and counts only code: not tests, not documentation', () => {
    expect(withConfig(team, patch('src/ui/a.ts', 10))).toBe('one');
    expect(withConfig(team, patch('src/ui/a.ts', 11))).toBe('both');
    expect(withConfig(team, patch('src/ui/a.ts', 4), patch('lib/b.js', 6, 1))).toBe('both');
    expect(withConfig(team, patch('src/ui/a.ts', 10), patch('spec/a.ts', 300), patch('docs/a.txt', 300))).toBe('one');
  });

  test('low-risk, test and doc patterns come from the config; a file in none of them needs both', () => {
    expect(withConfig(team, patch('docs/a.txt', 50))).toBe('none');
    expect(withConfig(team, patch('spec/a.ts', 50))).toBe('one');
    expect(withConfig(team, patch('src/api/a.ts', 1))).toBe('both');
    expect(withConfig(team, patch('lib/deep/c.js', 1))).toBe('both');
    expect(withConfig(team, patch('README.md', 1))).toBe('both');
  });

  test('alwaysBoth adds to the built-in list, and a config can neither list nor drop a sensitive word', () => {
    expect(withConfig(team, patch('src/ui/legacy/a.ts', 1))).toBe('both');
    expect(withConfig(config({ lowRisk: ['src/**/*.ts'], docs: ['**/*.md'], tests: ['**/*.test.ts'] }), patch('src/auth.ts', 1))).toBe('both');
    expect(withConfig(config({ lowRisk: ['src/**/*.ts'], docs: ['**/*.md'], tests: ['**/*.test.ts'] }), patch('docs/policy.md', 1))).toBe('both');
    expect(withConfig(config({ lowRisk: ['.github/**'], docs: ['.github/**'] }), patch('.github/workflows/ci.yml', 1))).toBe('both');
    expect(withConfig(config({ lowRisk: ['agents/*.md'] }), patch('agents/orchestrator.md', 1))).toBe('both');
  });

  test('the strict parser still decides first: a binary file, a mode change, a cut-short patch, a rename with no change in it', () => {
    expect(withConfig(team, 'diff --git a/src/ui/a.ts b/src/ui/a.ts\nBinary files a/src/ui/a.ts and b/src/ui/a.ts differ\n')).toBe('both');
    expect(withConfig(team, 'diff --git a/src/ui/a.ts b/src/ui/a.ts\nold mode 100644\nnew mode 100755\n')).toBe('both');
    expect(withConfig(team, 'diff --git a/src/ui/a.ts b/src/ui/a.ts\n@@ -1,3 +1,3 @@\n a\n')).toBe('both');
    expect(withConfig(team, 'diff --git a/src/ui/a.ts b/src/ui/b.ts\nsimilarity index 100%\nrename from src/ui/a.ts\nrename to src/ui/b.ts\n')).toBe('both');
    expect(withConfig(team, '')).toBe('both');
    expect(withConfig(team, patch('src/ui/a.ts', 1))).toBe('one');
  });

  test('a rename counts the lines of its record as code when either side is code', () => {
    const rename = 'diff --git a/spec/a.ts b/src/ui/a.ts\nsimilarity index 50%\nrename from spec/a.ts\nrename to src/ui/a.ts\n@@ -1,0 +1,12 @@\n' + '+y\n'.repeat(12);
    expect(withConfig(team, rename)).toBe('both');
  });
});

describe('G19 C7: a config cannot hide code or lower the gate (reviewer findings)', () => {
  test('README, CHANGELOG and LICENSE are file names, not prefixes of source files', () => {
    for (const path of ['src/READMEHelper.ts', 'src/ChangelogParser.ts', 'src/LICENSEcheck.ts', 'README.ts']) expect(byDefault(patch(path, 1))).toBe('both');
    expect(byDefault(patch('README', 1), patch('pkg/README.rst', 1), patch('CHANGELOG', 1), patch('LICENSE.txt', 1))).toBe('none');
  });

  test('a docs pattern never makes a code or config file documentation', () => {
    const wide = config({ docs: ['src/**', 'packages/**/*', 'conf/*'] });
    for (const path of ['src/a.ts', 'src/b.py', 'src/c.sh', 'conf/x.json', 'conf/x.yml', 'packages/a/b.tsx']) expect(withConfig(wide, patch(path, 1))).toBe('both');
    expect(withConfig(wide, patch('src/notes.md', 1))).toBe('none');
  });

  test('a path a config lists as code is counted as code, whatever a tests or docs pattern says about it', () => {
    const tricky = config({ lineLimit: 10, tests: ['src/**'], docs: ['src/**/*.ts'], lowRisk: ['src/**/*.ts'] });
    expect(withConfig(tricky, patch('src/a.ts', 10))).toBe('one');
    expect(withConfig(tricky, patch('src/a.ts', 11))).toBe('both');
    expect(withConfig(tricky, patch('src/a.ts', 500))).toBe('both');
    expect(withConfig(config({ lineLimit: 10, tests: ['src/**'] }), patch('src/a.ts', 500))).toBe('both');
    expect(withConfig(config({ lineLimit: 10, tests: ['src/**'] }), patch('src/test/a.ts', 500))).toBe('one');
  });

  test.each([
    'packages/plugin/server/team/reviewLevel.ts', 'packages/plugin/server/team/reviewConfig.ts', 'review-level.json', 'teams/x/review-level.json', 'packages/plugin/server/team/prompt.ts',
    'packages/plugin/server/team/briefCheck.ts', 'packages/plugin/server/team/typedTimeline.ts', 'packages/plugin/server/team/tools.ts', 'packages/plugin/server/team/confirm.ts',
    'packages/plugin/server/team/explicit.ts', 'packages/plugin/server/team/shellCommands.ts', 'packages/plugin/server/team/prReview.ts', 'packages/plugin/server/team/policy.ts',
    'packages/plugin/test/team/reviewLevel.test.ts', 'packages/plugin/test/team/typedTimeline.test.ts',
  ])('both: %s, even when the config calls it documentation, a test and low-risk code', path => {
    const everything = config({ docs: [path], tests: [path], lowRisk: [path, '**/*.ts', '**/*.json'], alwaysBoth: [] });
    expect(withConfig(everything, patch(path, 1))).toBe('both');
    expect(withConfig(config({ docs: ['**/*.md', '**/*.ts', '**/*.json'], tests: ['**/*'].filter(() => false), lowRisk: ['x/*'] }), patch(path, 1))).toBe('both');
  });
});

describe('G19 C7: round 2 findings (README.sh as docs, rule text in the default, test globs, hostile globs)', () => {
  test('only prose is documentation: README.sh, LICENSE.py, CHANGELOG.js, README.mts are code, in the default and in this team\'s config', () => {
    for (const path of ['README.sh', 'LICENSE.py', 'CHANGELOG.js', 'README.mts', 'pkg/README.cts', 'README.json', 'README.yml']) {
      expect(byDefault(patch(path, 1))).toBe('both');
      expect(withConfig(TEAM_FILE, patch(path, 1))).toBe('both');
    }
    const broad = config({ docs: ['build/**', 'ops/**'] });
    for (const path of ['build/Makefile', 'build/Dockerfile', 'ops/Rakefile', 'ops/Jenkins', 'ops/run']) expect(withConfig(broad, patch(path, 1))).toBe('both');
    expect(withConfig(broad, patch('ops/README', 1), patch('ops/NOTICE', 1))).toBe('none');
    expect(byDefault(patch('README', 1), patch('README.md', 1), patch('pkg/README.rst', 1), patch('LICENSE.txt', 1), patch('CHANGELOG', 1))).toBe('none');
  });

  test.each(['docs/rules.md', 'docs/prompt.md', 'packages/x/prompts/system.md', 'GEMINI.md', 'CLAUDE.local.md', 'AGENTS.override.md', 'x/SKILL.md', 'a/b.mdc', '.cursorrules', '.windsurfrules', '.github/copilot-instructions.md', 'docs/instructions.md'])(
    'both: %s is rule text, in the default too', path => {
      expect(byDefault(patch(path, 1))).toBe('both');
    });

  test('a tests pattern alone does not exempt production code: it also needs a test folder or a test file name', () => {
    const wide = config({ lineLimit: 10, tests: ['src/**', '**/*.ts'] });
    expect(withConfig(wide, patch('src/a.ts', 500))).toBe('both');
    expect(withConfig(wide, patch('src/a.test.ts', 500))).toBe('one');
    expect(withConfig(wide, patch('src/__tests__/a.ts', 500))).toBe('one');
    expect(withConfig(wide, patch('src/spec/a.ts', 500))).toBe('one');
    expect(withConfig(wide, patch('src/latest/a.ts', 500))).toBe('both');
  });

  test('alwaysBoth also matches a folder name, not only a file name', () => {
    const c = config({ lowRisk: ['src/**/*.ts'], alwaysBoth: ['*billing*', 'src/legacy'] });
    expect(withConfig(c, patch('src/ok/a.ts', 1))).toBe('one');
    expect(withConfig(c, patch('src/billingz/a.ts', 1))).toBe('both');
    expect(withConfig(c, patch('src/legacy/deep/a.ts', 1))).toBe('both');
  });

  test.each(['*.*', '**/*.*', '*.**', '**/**/**/**/**/a'])('refused: the pattern %s (every extension, or too many **)', pattern => {
    for (const key of ['docs', 'tests', 'lowRisk']) expect(parseReviewConfig(JSON.stringify({ [key]: [pattern] }))).toHaveProperty('error');
  });
});

describe('G19 C7: a patch with no change in it is not a readable change', () => {
  const doc = (hunk: string) => `diff --git a/docs/a.md b/docs/a.md\nindex 1..2 100644\n--- a/docs/a.md\n+++ b/docs/a.md\n${hunk}`;
  const code = (hunk: string) => `diff --git a/src/ui/a.ts b/src/ui/a.ts\nindex 1..2 100644\n--- a/src/ui/a.ts\n+++ b/src/ui/a.ts\n${hunk}`;
  const team = config({ lowRisk: ['src/ui/**/*.ts'] });

  test('both: a zero-length or context-only hunk, for documentation and for code', () => {
    for (const hunk of ['@@ -0,0 +0,0 @@\n', '@@ -1 +1 @@\n a\n', '@@ -1,2 +1,2 @@\n a\n b\n']) {
      expect(withConfig(team, doc(hunk))).toBe('both');
      expect(withConfig(team, code(hunk))).toBe('both');
    }
    expect(withConfig(team, doc('@@ -1 +1 @@\n-a\n+b\n'))).toBe('none');
    expect(withConfig(team, code('@@ -1 +1 @@\n-a\n+b\n'))).toBe('one');
  });
});

describe('G19 C7: the config file is checked, and a bad one is never read as the default', () => {
  const good = { lineLimit: 50, docs: ['*.md'], tests: ['t/'], lowRisk: ['a/*.ts'], alwaysBoth: ['b/'] };

  test('a valid file is read, and absent keys keep the default', () => {
    expect(parseReviewConfig(JSON.stringify(good))).toEqual({ config: { ...good, alwaysBoth: ['b/'] } });
    expect(parseReviewConfig('{}')).toEqual({ config: DEFAULT_REVIEW_CONFIG });
  });

  test.each([
    ['not JSON', '{'], ['an array', '[]'], ['null', 'null'], ['an unknown key', JSON.stringify({ ...good, sensitiveWords: [] })],
    ['a limit of 0', JSON.stringify({ lineLimit: 0 })], ['a fractional limit', JSON.stringify({ lineLimit: 2.5 })], ['a limit over 1000', JSON.stringify({ lineLimit: 5000 })],
    ['a limit that is a string', JSON.stringify({ lineLimit: '50' })], ['a list that is not a list', JSON.stringify({ docs: '*.md' })],
    ['an empty pattern', JSON.stringify({ lowRisk: [''] })], ['a pattern that is not a string', JSON.stringify({ lowRisk: [3] })],
    ['a pattern matching every file', JSON.stringify({ lowRisk: ['**'] })], ['a * pattern', JSON.stringify({ lowRisk: ['*'] })], ['a / pattern', JSON.stringify({ lowRisk: ['/'] })],
    ['an absolute pattern', JSON.stringify({ lowRisk: ['/etc/*'] })], ['a pattern that climbs out', JSON.stringify({ lowRisk: ['../x/*'] })],
  ])('refused: %s', (_name, text) => {
    expect(parseReviewConfig(text)).toHaveProperty('error');
  });

  test('globs: a name anywhere, a folder anywhere, a path from the root, ** across folders, case ignored', () => {
    const matches = (pattern: string, path: string) => globToRegExp(pattern).test(path);
    expect(matches('*.md', 'a/b/c.md')).toBe(true);
    expect(matches('*.md', 'c.mdx')).toBe(false);
    expect(matches('test/', 'a/test/b.ts')).toBe(true);
    expect(matches('test/', 'a/latest/b.ts')).toBe(false);
    expect(matches('src/*.ts', 'src/a.ts')).toBe(true);
    expect(matches('src/*.ts', 'src/x/a.ts')).toBe(false);
    expect(matches('src/**/*.ts', 'src/a.ts')).toBe(true);
    expect(matches('src/**/*.ts', 'src/x/y/a.ts')).toBe(true);
    expect(matches('src/**/*.ts', 'lib/src/a.ts')).toBe(false);
    expect(matches('README*', 'pkg/readme.md')).toBe(true);
    expect(matches('a?.ts', 'ab.ts')).toBe(true);
    expect(matches('a.b', 'axb')).toBe(false);
  });
});

describe('G19 C7: which config the command uses', () => {
  let home: string;
  const ID = '11111111-2222-4333-8444-555555555555';
  const env = (extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv => ({ AGENT_TEAMS_HOME: home, ...extra });
  const makeTeam = (id: string, extra: object = {}, file?: string) => {
    const folder = join(home, 'teams', id);
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, 'team.json'), JSON.stringify({ id, name: 'x', createdAt: '2026-01-01', members: [{ label: 'coder-1', agentId: 'agent-coder' }], ...extra }));
    if (file !== undefined) writeFileSync(join(folder, REVIEW_CONFIG_FILE), file);
  };

  beforeEach(() => { home = mkdtempSync(join(tmpdir(), 'agent-teams-review-level-')); });
  afterEach(() => { rmSync(home, { recursive: true, force: true }); });

  test('--team: the team\'s review-level.json, found by id or by the short form', () => {
    makeTeam(ID, {}, JSON.stringify({ lineLimit: 7 }));
    expect(loadReviewConfig({ team: ID, env: env() }).config.lineLimit).toBe(7);
    expect(loadReviewConfig({ team: ID.slice(0, 8), env: env() }).config.lineLimit).toBe(7);
  });

  test('no flag: the team whose orchestrator session is this one, or whose member agent this is', () => {
    const session = 'ses_abcdefghijklmnopqrstuvwxyz';
    makeTeam(teamIdForSession(session), { orchestrator: { sessionId: session, agentId: 'agent-orch' }, members: [] }, JSON.stringify({ lineLimit: 8 }));
    expect(loadReviewConfig({ env: env({ OPENCODE_SESSION_ID: session }) }).config.lineLimit).toBe(8);
    makeTeam(ID, {}, JSON.stringify({ lineLimit: 9 }));
    const coder = loadReviewConfig({ env: env({ PASEO_AGENT_ID: 'agent-coder', OPENCODE_SESSION_ID: 'ses_otherotherotherother' }) });
    expect(coder.config.lineLimit).toBe(9);
    expect(coder.source).toContain(ID);
  });

  test('a team with no file, or no team at all: the built-in default', () => {
    makeTeam(ID);
    const none = loadReviewConfig({ team: ID, env: env() });
    expect(none).toMatchObject({ config: DEFAULT_REVIEW_CONFIG });
    expect(none.error).toBeUndefined();
    expect(none.source).toContain('built-in default');
    expect(loadReviewConfig({ env: env() })).toMatchObject({ config: DEFAULT_REVIEW_CONFIG, source: expect.stringContaining('built-in default') });
  });

  test('the recorded identity decides, not an id derived from a session: a rehomed team, an ended team, and two teams', () => {
    const oldSession = 'ses_oldoldoldoldoldoldoldold';
    const newSession = 'ses_newnewnewnewnewnewnewnew';
    makeTeam(teamIdForSession(oldSession), { orchestrator: { sessionId: newSession, agentId: 'agent-new' }, members: [] }, JSON.stringify({ lineLimit: 8 }));
    expect(loadReviewConfig({ env: env({ OPENCODE_SESSION_ID: oldSession }) }).source).toContain('built-in default');
    expect(loadReviewConfig({ env: env({ OPENCODE_SESSION_ID: newSession }) }).config.lineLimit).toBe(8);
    expect(loadReviewConfig({ env: env({ PASEO_AGENT_ID: 'agent-new' }) }).config.lineLimit).toBe(8);
    makeTeam(ID, { endedAt: '2026-01-02', orchestrator: { sessionId: 'ses_endedendedendedendedend', agentId: 'agent-ended' }, members: [] }, JSON.stringify({ lineLimit: 9 }));
    expect(loadReviewConfig({ env: env({ PASEO_AGENT_ID: 'agent-ended' }) }).source).toContain('built-in default');
    expect(loadReviewConfig({ team: ID, env: env() }).config.lineLimit).toBe(9);
    makeTeam('99999999-2222-4333-8444-555555555555', { members: [{ label: 'x', agentId: 'agent-new' }] }, JSON.stringify({ lineLimit: 50 }));
    const both = loadReviewConfig({ env: env({ PASEO_AGENT_ID: 'agent-new' }) });
    expect(both.error).toContain('2 teams');
    expect(describeReviewLevel(patch('docs/a.md', 1), false, both)).toMatch(/^both:/);
  });

  test('--config names a file, and wins over the team', () => {
    makeTeam(ID, {}, JSON.stringify({ lineLimit: 7 }));
    const file = join(home, 'mine.json');
    writeFileSync(file, JSON.stringify({ lineLimit: 3 }));
    expect(loadReviewConfig({ team: ID, file, env: env() }).config.lineLimit).toBe(3);
  });

  test.each([
    ['an invalid team file', () => makeTeam(ID, {}, '{"lineLimit":0}'), { team: ID }],
    ['an unreadable team file (not JSON)', () => makeTeam(ID, {}, 'nope'), { team: ID }],
    ['a team that does not exist', () => makeTeam(ID), { team: 'ffffffff-ffff-4fff-8fff-ffffffffffff' }],
    ['a --config file that is missing', () => makeTeam(ID), { file: '/nonexistent/review-level.json' }],
  ])('an error, which the command answers with both: %s', (_name, setup, options) => {
    setup();
    const loaded = loadReviewConfig({ ...options, env: env() });
    expect(loaded.error).toBeTruthy();
    const out = describeReviewLevel(patch('docs/a.md', 1), false, loaded);
    expect(out).toMatch(/^both: both reviewers/);
    expect(out).toContain('the config could not be used');
    expect(JSON.parse(describeReviewLevel(patch('docs/a.md', 1), true, loaded))).toMatchObject({ level: 'both' });
  });
});
