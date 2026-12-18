// The user's OpenAI account is not used: a GPT member runs on `openrouter/openai/<name>`. What the product tells a model to pick, or pins
// itself, must not name a direct `openai/<name>` (or `opencode/gpt...`) model.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { OPERATIONS_RULES } from '../../server/team/prompt';

const plugin = join(__dirname, '..', '..');
const repo = join(plugin, '..', '..');
const DIRECT = /(?<![\w/.-])(?:openai\/(?:gpt|o\d)[\w.-]*|opencode\/gpt[\w.-]*)/g;

const files = (dir: string, ext: RegExp): string[] => readdirSync(dir, { withFileTypes: true }).flatMap(e => (e.isDirectory() ? files(join(dir, e.name), ext) : ext.test(e.name) ? [join(dir, e.name)] : []));
const direct = (text: string): string[] => text.match(DIRECT) ?? [];

describe('no direct OpenAI model in what the product picks or tells a model to pick', () => {
  test('templates, the orchestrator agent, the skills and the README', () => {
    const found = [...files(join(plugin, 'templates'), /\.md$/), ...files(join(plugin, 'skills'), /\.md$/), join(plugin, 'agents', 'orchestrator.md'), join(repo, 'README.md')]
      .flatMap(file => direct(readFileSync(file, 'utf8')).map(model => `${file.slice(repo.length + 1)}: ${model}`));
    expect(found).toEqual([]);
  });

  test('the operations rules every orchestrator gets', () => {
    expect(direct(OPERATIONS_RULES)).toEqual([]);
  });

  test('the orchestrator is told the form to use, with the model the user asked for', () => {
    expect(OPERATIONS_RULES).toContain('`openrouter/openai/gpt-6.2-sol` for "GPT 6.2 Sol"');
    expect(OPERATIONS_RULES).toContain('never a direct `openai/<name>` or `opencode/<name>` one');
  });

  test('the rule reads the same in the agent file, the skill and the prompt', () => {
    const rule = 'a GPT model is always `openrouter/openai/<name>`, never a direct `openai/<name>` or `opencode/<name>` one';
    for (const file of [join(plugin, 'agents', 'orchestrator.md'), join(plugin, 'skills', 'team-status', 'SKILL.md')]) expect(readFileSync(file, 'utf8')).toContain(rule);
  });

  test('the calibration runner and its doc default Sol to openrouter/openai/gpt-6.2-sol (the 5.6 runs stay in the results record)', () => {
    const SOL = 'openrouter/openai/gpt-6.2-sol';
    const runner = readFileSync(join(plugin, 'eval', 'live', 'calibrate.ts'), 'utf8');
    expect(runner).toContain(`'reviewer-sol': '${SOL}'`);
    expect(runner).not.toMatch(/'reviewer-sol': '[^']*gpt-5/);
    const doc = readFileSync(join(repo, 'docs', 'evals.md'), 'utf8');
    expect(doc).toContain(`reviewer-sol=${SOL}`);
    expect(doc).not.toMatch(/reviewer-sol=[^`\s]*gpt-5/);
  });

  test('the check itself finds a direct model and lets the OpenRouter form through', () => {
    expect(direct('use openai/gpt-6.2-sol or opencode/gpt-6.2-sol')).toEqual(['openai/gpt-6.2-sol', 'opencode/gpt-6.2-sol']);
    expect(direct('use `openrouter/openai/gpt-6.2-sol`, openai/<name> and "openai/..."')).toEqual([]);
  });
});
