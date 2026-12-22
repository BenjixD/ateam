import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { CODER_MERGE_RULE, buildTeamPrompt, REVIEW_RULES } from '../../server/team/prompt';
import { BUILTIN_TEMPLATES } from '../../server/teams/builtin';
import { buildCharter } from '../../server/teams';
import { parseTemplate } from '../../server/teams/format';
import { describeReviewLevel, parseDiff, reviewLevel, SHORT_BRIEF } from '../../server/team/reviewLevel';
import { parseReviewConfig, type ReviewConfig } from '../../server/team/reviewConfig';

const patch = (path: string, added: number, removed = 0): string =>
  `diff --git a/${path} b/${path}\nindex 1..2 100644\n--- a/${path}\n+++ b/${path}\n@@ -1,${removed} +1,${added} @@\n${'-x\n'.repeat(removed)}${'+y\n'.repeat(added)}`;
/** This team's own config (the same file as the team folder's review-level.json): every test below that does not say otherwise runs against it. */
const TEAM = (parseReviewConfig(readFileSync(join(__dirname, 'reviewLevel.team.json'), 'utf8')) as { config: ReviewConfig }).config;
const SMALL_DIFF_LINES = TEAM.lineLimit;
const level = (...parts: string[]) => reviewLevel(parseDiff(parts.join('')), TEAM).level;

describe('parseDiff', () => {
  test('counts changed lines and not the file headers, and reads every path of a rename', () => {
    const diff = parseDiff(patch('a.ts', 3, 2) + 'diff --git a/old.ts b/new.ts\nsimilarity index 90%\nrename from old.ts\nrename to new.ts\n@@ -1 +1 @@\n-a\n+b\n');
    expect(diff.lines).toBe(7);
    expect(diff.files).toEqual(['a.ts', 'old.ts', 'new.ts']);
  });

  test('a binary file is flagged and an empty text has no files', () => {
    expect(parseDiff('diff --git a/x.png b/x.png\nBinary files a/x.png and b/x.png differ\n').binary).toBe(true);
    expect(parseDiff('')).toEqual({ files: [], lines: 0, records: [], binary: false, mode: false, unreadable: false });
  });
});

describe('G19 C1: the review level comes from the diff', () => {
  test('none: a change to documentation only', () => {
    expect(level(patch('docs/design.md', 300), patch('README.md', 5))).toBe('none');
    expect(level(patch('packages/plugin/OVERVIEW.md', 2))).toBe('none');
  });

  test('one: a small change away from permission, policy, consent and merge-gate code, with tests that are not counted', () => {
    expect(level(patch('packages/plugin/server/team/health.ts', 40), patch('packages/plugin/test/team/health.test.ts', 40, 20))).toBe('one');
    expect(level(patch('packages/plugin/server/team/health.ts', SMALL_DIFF_LINES))).toBe('one');
  });

  test('both: more lines of code than the limit; tests and documentation are not counted', () => {
    expect(level(patch('packages/plugin/server/team/health.ts', SMALL_DIFF_LINES + 1))).toBe('both');
    expect(level(patch('packages/plugin/server/team/health.ts', 60), patch('packages/plugin/server/team/census.ts', 41))).toBe('both');
    expect(level(patch('packages/plugin/server/team/health.ts', 60), patch('packages/plugin/test/team/health.test.ts', 500), patch('docs/a.md', 500))).toBe('one');
    expect(level(patch('packages/plugin/test/team/health.test.ts', 900))).toBe('one');
  });

  test.each([
    'packages/plugin/server/team/policy.ts', 'packages/plugin/server/team/permissions.ts', 'packages/plugin/server/team/confirm.ts',
    'packages/plugin/server/team/explicit.ts', 'packages/plugin/server/team/approvalFlow.ts', 'packages/plugin/server/team/shellCommands.ts',
    'packages/plugin/server/team/prReview.ts', 'packages/plugin/server/team/tools.ts', 'packages/plugin/server/team/reviewLevel.ts', 'packages/plugin/test/team/amend.test.ts',
  ])('both: a one-line change to %s', path => {
    expect(level(patch(path, 1))).toBe('both');
  });

  test('both: rule text is not documentation, even as Markdown, and a rename into or out of a risky file is both', () => {
    expect(level(patch('packages/plugin/agents/orchestrator.md', 1))).toBe('both');
    expect(level(patch('packages/plugin/skills/team-start/SKILL.md', 1))).toBe('both');
    expect(level(patch('packages/plugin/server/team/prompt.ts', 1))).toBe('both');
    expect(level('diff --git a/server/team/health.ts b/server/team/policy.ts\nrename from server/team/health.ts\nrename to server/team/policy.ts\n')).toBe('both');
  });

  test('both: documentation with code, a binary file, and nothing to read', () => {
    expect(level(patch('docs/design.md', 3), patch('packages/plugin/server/team/health.ts', 3, 3))).toBe('one');
    expect(level(patch('docs/design.md', 3), patch('packages/plugin/server/team/policy.ts', 1))).toBe('both');
    expect(level('diff --git a/x.png b/x.png\nBinary files a/x.png and b/x.png differ\n')).toBe('both');
    expect(level('diff --git a/x.png b/x.png\nBinary files a/x.png and b/x.png differ\ndiff --git a/a.ts b/a.ts\n')).toBe('both');
    expect(level('')).toBe('both');
  });

  test('both: rule files that are Markdown but not documentation, and source that is not ordinary', () => {
    for (const path of ['packages/plugin/aoo/pr-review/pr-review-team.md', 'packages/plugin/eval/scenarios/x/worker-brief.md', 'packages/plugin/package.json', 'packages/plugin/scripts/gen-pack.mjs', 'packages/plugin/pack/rules/a.md', 'packages/plugin/agents/README.md', 'packages/plugin/skills/team-start/README.md', 'packages/plugin/server/team/taskTools.ts', 'packages/plugin/server/team/retire.ts', 'packages/plugin/server/adopt/command.ts', 'packages/plugin/templates/full-team.md', '.github/workflows/ci.yml']) expect(level(patch(path, 1))).toBe('both');
  });

  test.each(['grants', 'actionGrants', 'ownPaths', 'packRules'])('both: server/team/%s.ts holds permissions or rule text', name => {
    expect(level(patch(`packages/plugin/server/team/${name}.ts`, 2))).toBe('both');
  });
  test.each(['server/model/destinations.ts', 'server/models/allowed.ts', 'server/teams/charter.ts', 'server/inbox/budget.ts'])('both: %s', path => {
    expect(level(patch(`packages/plugin/${path}`, 2))).toBe('both');
  });

  test('both: a header git quoted (a non-ASCII path) or one that names two paths with no rename is never guessed at', () => {
    const quoted = 'diff --git "a/server/team/policy\\303\\251.ts" "b/server/team/policy\\303\\251.ts"\n@@ -1 +1 @@\n-a\n+b\n';
    expect(level(patch('README.md', 3), quoted)).toBe('both');
    expect(level(patch('packages/plugin/server/team/health.ts', 3), quoted)).toBe('both');
    expect(level(patch('docs/a.md', 1), 'diff --git a/docs/a.md b/server/team/policy.ts\n@@ -1 +1 @@\n-a\n+b\n')).toBe('both');
  });

  test('both: a rename or copy with no change in it, which could be a symlink moved to point elsewhere, is not documentation', () => {
    expect(level('diff --git a/docs/a.md b/docs/b.md\nsimilarity index 100%\nrename from docs/a.md\nrename to docs/b.md\n')).toBe('both');
  });

  test.each(['briefCheck', 'typedTimeline', 'prStates', 'panes', 'names', 'projectFiles', 'providerFault', 'dryRun', 'setup', 'launch', 'start', 'store', 'providers', 'meta', 'plugin', 'reset', 'roster', 'turnEnd', 'pack'])('both: server/team/%s.ts is not on the list of ordinary source', name => {
    expect(level(patch(`packages/plugin/server/team/${name}.ts`, 1))).toBe('both');
  });
  test('both: bin, shared, adopt, agent, gate and other server folders are not ordinary', () => {
    for (const path of ['bin/agent-teams.ts', 'shared/settings.ts', 'server/agent/install.ts', 'server/gate/x.ts', 'server/shared/x.ts', 'server/teams/builtin.ts', 'server/reload/x.ts']) expect(level(patch(`packages/plugin/${path}`, 1))).toBe('both');
  });

  test('both: a patch that is cut short never counts as a small one', () => {
    const header = 'diff --git a/packages/plugin/server/team/health.ts b/packages/plugin/server/team/health.ts\n';
    expect(level(header)).toBe('both');
    expect(level(header + '--- a/packages/plugin/server/team/health.ts\n+++ b/packages/plugin/server/team/health.ts\n@@ -1,3 +1,3 @@\n a\n-b\n+c\n')).toBe('both');
    expect(level(header + '@@ -1,2 +1,2 @@\n a\n-b\n+c\n d\n+e\n')).toBe('both');
    expect(level(patch('docs/a.md', 2) + 'diff --git a/docs/b.md b/docs/b.md\n')).toBe('both');
    expect(level('stray text\n' + patch('docs/a.md', 2))).toBe('both');
    expect(level(patch('packages/plugin/server/team/health.ts', 2))).toBe('one');
  });

  test('both: a rename or copy needs both its lines, and they must agree with the header', () => {
    const doc = (extra: string) => `diff --git a/docs/a.md b/docs/b.md\n${extra}`;
    expect(level(doc('rename from docs/a.md\n'))).toBe('both');
    expect(level(doc('rename to docs/b.md\n'))).toBe('both');
    expect(level(doc('rename from docs/a.md\nrename to docs/c.md\n'))).toBe('both');
    expect(level(doc('rename from docs/a.md\nrename to docs/b.md\n'))).toBe('both');
    expect(level(doc('copy from docs/a.md\ncopy to docs/b.md\n'))).toBe('both');
  });

  test('both: Markdown that is binary, or whose mode or type changed, is not prose', () => {
    expect(level('diff --git a/docs/a.md b/docs/a.md\nBinary files a/docs/a.md and b/docs/a.md differ\n')).toBe('both');
    expect(level('diff --git a/docs/a.md b/docs/a.md\nGIT binary patch\nliteral 5\nabcde\n\n')).toBe('both');
    expect(level('diff --git a/docs/a.md b/docs/a.md\nold mode 100644\nnew mode 100755\n@@ -1 +1 @@\n-a\n+b\n')).toBe('both');
    expect(level('diff --git a/docs/a.md b/docs/a.md\nold mode 100644\nnew mode 120000\n')).toBe('both');
    expect(level('diff --git a/docs/a.md b/docs/a.md\nnew file mode 120000\n@@ -0,0 +1 @@\n+x\n')).toBe('both');
    expect(level('diff --git a/docs/a.md b/docs/a.md\nnew file mode 100644\n--- /dev/null\n+++ b/docs/a.md\n@@ -0,0 +1 @@\n+x\n')).toBe('none');
  });

  test('both: editing the target of an existing symlink (index line mode 120000, or a submodule 160000), also in Markdown', () => {
    expect(level('diff --git a/docs/a.md b/docs/a.md\nindex 1234567..89abcde 120000\n--- a/docs/a.md\n+++ b/docs/a.md\n@@ -1 +1 @@\n-x\n+y\n')).toBe('both');
    expect(level('diff --git a/sub b/sub\nindex 1234567..89abcde 160000\n--- a/sub\n+++ b/sub\n@@ -1 +1 @@\n-Subproject commit a\n+Subproject commit b\n')).toBe('both');
    expect(level('diff --git a/docs/a.md b/docs/a.md\nindex 1234567..89abcde 100644\n--- a/docs/a.md\n+++ b/docs/a.md\n@@ -1 +1 @@\n-x\n+y\n')).toBe('none');
  });

  test('content that looks like a header does not end a hunk or hide a file', () => {
    const body = 'diff --git a/docs/a.md b/docs/a.md\n@@ -1 +1 @@\n--- a/server/team/policy.ts\n+++ b/server/team/policy.ts\n';
    expect(parseDiff(body).lines).toBe(2);
    expect(level(body)).toBe('none');
    expect(level(patch('docs/a.md', 1) + '--- a/packages/plugin/server/team/policy.ts\n+++ b/packages/plugin/server/team/policy.ts\n')).toBe('both');
  });

  test('the command prints the level, the reason, and the short brief for one only', () => {
    expect(describeReviewLevel(patch('docs/a.md', 9), false, { config: TEAM, source: 'team file' })).toMatch(/^none: no reviewer/);
    const one = describeReviewLevel(patch('packages/plugin/server/team/health.ts', 9), false, { config: TEAM, source: 'team file' });
    expect(one).toMatch(/^one: one reviewer of the pair approves the exact head \(9 changed lines of code, 0 of tests or documentation not counted, in 1 files/);
    expect(one).toContain('config: team file');
    expect(one).toContain(SHORT_BRIEF);
    const both = describeReviewLevel(patch('packages/plugin/server/team/policy.ts', 9), false, { config: TEAM, source: 'team file' });
    expect(both).toMatch(/^both: both reviewers/);
    expect(both).not.toContain('Short brief');
    expect(JSON.parse(describeReviewLevel(patch('packages/plugin/server/team/health.ts', 9), true, { config: TEAM, source: 'team file' }))).toMatchObject({ level: 'one', lines: 9, config: 'team file' });
  });
});

describe('G19 C1, C2: the rules', () => {
  const charter = buildCharter(parseTemplate(BUILTIN_TEMPLATES['full-team.md']).template!);
  const input = (label: string) => ({ meta: { teamId: 't', label }, teamFile: '/t/TEAM.md', templatesDir: '/templates', team: { charter } as never });

  test('the orchestrator has the review rule in its prompt (not repeated in its agent file); the reviewer rule names the short brief', () => {
    expect(REVIEW_RULES).toContain('fast lane (review level: none / one / both)');
    expect(buildTeamPrompt(input('orchestrator'))).toContain(REVIEW_RULES);
    expect(readFileSync(join(__dirname, '../../agents/orchestrator.md'), 'utf8')).not.toContain(REVIEW_RULES);
    for (const word of ['review-level', 'none', 'one', 'both', 'review-level.json', 'lines of code', 'tests not counted', 'sensitive', 'never by anyone\'s word', 'short', 'may edit review-level.json only when your task']) expect(REVIEW_RULES).toContain(word);
  });

  test('the term is the same in the CLI help and the glossary: fast lane', () => {
    const cli = readFileSync(join(__dirname, '../../bin/agent-teams.ts'), 'utf8');
    expect(cli).toMatch(/agent-teams review-level \[[^\n]*\(the fast lane: how many reviewers a PR needs, none \/ one \/ both;/);
    expect(cli).toContain('review-level (the fast lane): the team whose review-level.json to use');
    expect(readFileSync(join(__dirname, '../../../../docs/glossary.md'), 'utf8')).toMatch(/\| \*\*Fast lane\*\* \|[^\n]*`none`[^\n]*`one`[^\n]*`both`/);
  });

  test('a coder is told to run the check and name the level; a reviewer is not', () => {
    expect(buildTeamPrompt(input('coder-1'))).toContain(CODER_MERGE_RULE);
    expect(CODER_MERGE_RULE).toContain('fast lane');
    expect(CODER_MERGE_RULE).toContain('agent-teams review-level');
    expect(CODER_MERGE_RULE).toContain('review-level.json only if your task says so');
    expect(buildTeamPrompt(input('reviewer-1'))).not.toContain(CODER_MERGE_RULE);
  });
});
