import { describe, expect, test } from 'vitest';
import { buildTeamPrompt, shellQuote } from '../../server/team/prompt';
import { BUILTIN_TEMPLATES } from '../../server/teams/builtin';
import { parseTemplate } from '../../server/teams/format';

const prompt = (templatesDir: string) => buildTeamPrompt({ meta: { teamId: 'p', label: 'orchestrator' }, teamFile: '/t/TEAM.md', templatesDir });

describe('the templates folder in the orchestrator\'s shell commands', () => {
  test('a plain path is left as it is', () => {
    expect(prompt('/home/u/.config/agent-teams/templates')).toContain('templates show <name> --templates /home/u/.config/agent-teams/templates`');
  });

  test('a path with spaces or a quote is one shell word', () => {
    const text = prompt("/Users/a b/it's here/templates");
    expect(text).toContain("--templates '/Users/a b/it'\\''s here/templates'");
    expect(text).toContain("--templates '/Users/a b/it'\\''s here/templates' --to <your drafts folder>");
    expect(shellQuote('/a b')).toBe("'/a b'");
    expect(shellQuote('/a$(x)')).toBe("'/a$(x)'");
  });
});

describe('the reviewers grade against a goal\'s criteria', () => {
  const graders: Array<[string, string, string]> = [['full-team.md', 'reviewer-1', 'coder-1, coder-2, coder-3'], ['feature-team.md', 'reviewer', 'coder-1, coder-2'], ['solo-review.md', 'reviewer', 'coder']];
  const memberOf = (file: string, label: string) => parseTemplate(BUILTIN_TEMPLATES[file]).template!.members.find(m => m.label === label);

  test.each(graders)('%s: the reviewer runs the checks, shows red to green, blocks only on what may block, fills a table and a coverage line', file => {
    const text = BUILTIN_TEMPLATES[file];
    for (const phrase of ['Goal G<n>', 'a claim, not evidence', 'take red to green from the coder\'s evidence', 'vacuous', '5 runs on the base and 5 on the change', "the directive's plain meaning", 'whose quote you recognise', '`draft` criteria (a `draft` signal too) and `grader` judgements are notes you report, never a reason to block', 'unverifiable: no executable signal', 'Criteria table (id | by | check | verdict | evidence | red to green)', 'coverage line', 'enforced in code and not only in prompt text', 'attributed to its real origin', 'Without a goal in the task, review as before'])
      expect(text, phrase).toContain(phrase);
    expect(text).toContain('Do not edit code.');
    expect(text).toContain('a `signal` criterion marked `user` or `approved` whose check fails at this head (your probe or the coder\'s output)');
    expect(text).not.toMatch(/or a `signal` check you ran/);
    expect(text).toContain('P10 reserves the full suite to the coder: never run it or a base worktree');
    expect(text).toContain('A finding blocks only on a failing command at this head or a bug a user would hit');
    expect(text).toContain('only their count is reported, and no list of minor notes is kept');
    expect(text).not.toContain('Run the checks yourself');
    const reviewerPart = text.slice(text.indexOf('Grade from evidence at this head'));
    expect(reviewerPart).toContain('never run the full suite (the coder runs it once, P10)');
    expect(reviewerPart).not.toContain('run the full suite at most once');
  });

  test('the templates still parse, keep their members and who each checks', () => {
    for (const [file, id, checks] of graders) {
      const parsed = parseTemplate(BUILTIN_TEMPLATES[file]);
      expect(parsed.template, file).toBeDefined();
      expect(parsed.errors, file).toEqual([]);
      const reviewer = memberOf(file, id)!;
      expect(reviewer.checks.sort()).toEqual(checks.split(', ').sort());
    }
    const pair = parseTemplate(BUILTIN_TEMPLATES['research-pair.md']).template!;
    expect(pair.members.map(m => m.label)).toEqual(['researcher', 'research-adversary']);
    expect(pair.members[1].checks).toEqual(['researcher']);
  });

  test('research-pair: the adversary says per criterion whether the findings support it', () => {
    const text = BUILTIN_TEMPLATES['research-pair.md'];
    for (const phrase of ['Goal G<n>', 'supported, unsupported, not checkable', 'a claim, not evidence', '`approved` and `draft` criteria are notes', 'Criteria table (id | by | verdict | source)', 'coverage line', 'Without a goal in the task, challenge as before'])
      expect(text, phrase).toContain(phrase);
  });

  test('a template with no goal still reads as before: the reviewer finishes with approve or changes required', () => {
    expect(BUILTIN_TEMPLATES['solo-review.md']).toContain('message `approve` or `changes required: <one sentence>`');
  });
});
