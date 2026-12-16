import { describe, expect, test } from 'vitest';
import { buildTeamPrompt, shellQuote } from '../../server/team/prompt';

const prompt = (templatesDir: string) => buildTeamPrompt({ meta: { project: 'p', label: 'orchestrator' }, teamFile: '/t/TEAM.md', templatesDir });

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
