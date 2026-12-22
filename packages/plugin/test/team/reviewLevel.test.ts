import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { CODER_MERGE_RULE, buildTeamPrompt, REVIEW_RULES } from '../../server/team/prompt';
import { BUILTIN_TEMPLATES } from '../../server/teams/builtin';
import { buildCharter } from '../../server/teams';
import { parseTemplate } from '../../server/teams/format';
import { describeReviewLevel, parseDiff, reviewLevel, SHORT_BRIEF, SMALL_DIFF_LINES } from '../../server/team/reviewLevel';

const patch = (path: string, added: number, removed = 0): string =>
  `diff --git a/${path} b/${path}\nindex 1..2 100644\n--- a/${path}\n+++ b/${path}\n@@ -1,${removed} +1,${added} @@\n${'-x\n'.repeat(removed)}${'+y\n'.repeat(added)}`;
const level = (...parts: string[]) => reviewLevel(parseDiff(parts.join(''))).level;

describe('parseDiff', () => {
  test('counts changed lines and not the file headers, and reads every path of a rename', () => {
    const diff = parseDiff(patch('a.ts', 3, 2) + 'diff --git a/old.ts b/new.ts\nsimilarity index 90%\nrename from old.ts\nrename to new.ts\n@@ -1 +1 @@\n-a\n+b\n');
    expect(diff.lines).toBe(7);
    expect(diff.files).toEqual(['a.ts', 'old.ts', 'new.ts']);
  });

  test('a binary file is flagged and an empty text has no files', () => {
    expect(parseDiff('diff --git a/x.png b/x.png\nBinary files a/x.png and b/x.png differ\n').binary).toBe(true);
    expect(parseDiff('')).toEqual({ files: [], lines: 0, binary: false });
  });
});

describe('G19 C1: the review level comes from the diff', () => {
  test('none: a change to documentation only', () => {
    expect(level(patch('docs/design.md', 300), patch('README.md', 5))).toBe('none');
    expect(level(patch('packages/plugin/OVERVIEW.md', 2))).toBe('none');
  });

  test('one: a small change away from permission, policy, consent and merge-gate code, tests included', () => {
    expect(level(patch('packages/plugin/server/team/health.ts', 40), patch('packages/plugin/test/team/health.test.ts', 40, 20))).toBe('one');
    expect(level(patch('packages/plugin/server/team/health.ts', SMALL_DIFF_LINES))).toBe('one');
  });

  test('both: a diff over the limit, with tests counted', () => {
    expect(level(patch('packages/plugin/server/team/health.ts', SMALL_DIFF_LINES + 1))).toBe('both');
    expect(level(patch('packages/plugin/server/team/health.ts', 60), patch('packages/plugin/test/team/health.test.ts', 41))).toBe('both');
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
    expect(level('diff --git a/x.png b/x.png\nBinary files a/x.png and b/x.png differ\ndiff --git a/a.ts b/a.ts\n')).toBe('both');
    expect(level('')).toBe('both');
  });

  test('the command prints the level, the reason, and the short brief for one only', () => {
    expect(describeReviewLevel(patch('docs/a.md', 9), false)).toMatch(/^none: no reviewer/);
    const one = describeReviewLevel(patch('server/team/health.ts', 9), false);
    expect(one).toMatch(/^one: one reviewer of the pair approves the exact head \(9 changed lines in 1 files/);
    expect(one).toContain(SHORT_BRIEF);
    const both = describeReviewLevel(patch('server/team/policy.ts', 9), false);
    expect(both).toMatch(/^both: both reviewers/);
    expect(both).not.toContain('Short brief');
    expect(JSON.parse(describeReviewLevel(patch('server/team/health.ts', 9), true))).toMatchObject({ level: 'one', lines: 9 });
  });
});

describe('G19 C1, C2: the rules', () => {
  const charter = buildCharter(parseTemplate(BUILTIN_TEMPLATES['full-team.md']).template!);
  const input = (label: string) => ({ meta: { teamId: 't', label }, teamFile: '/t/TEAM.md', templatesDir: '/templates', team: { charter } as never });

  test('the orchestrator has the review rule in its prompt and its agent; the reviewer rule names the short brief', () => {
    expect(buildTeamPrompt(input('orchestrator'))).toContain(REVIEW_RULES);
    expect(readFileSync(join(__dirname, '../../agents/orchestrator.md'), 'utf8')).toContain(REVIEW_RULES);
    for (const word of ['review-level', 'none', 'one', 'both', '100 changed lines', 'never by anyone\'s word', 'short']) expect(REVIEW_RULES).toContain(word);
  });

  test('a coder is told to run the check and name the level; a reviewer is not', () => {
    expect(buildTeamPrompt(input('coder-1'))).toContain(CODER_MERGE_RULE);
    expect(CODER_MERGE_RULE).toContain('agent-teams review-level');
    expect(buildTeamPrompt(input('reviewer-1'))).not.toContain(CODER_MERGE_RULE);
  });
});
