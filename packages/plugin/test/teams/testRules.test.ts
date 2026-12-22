import { describe, expect, test } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BUILTIN_TEMPLATES } from '../../server/teams/builtin';
import { parseTemplate } from '../../server/teams/format';

const SHIPPED = fileURLToPath(new URL('../../templates', import.meta.url));
const files = readdirSync(SHIPPED).filter(f => f.endsWith('.md'));

/** Every coder and reviewer brief says how to run tests without piling suites up on the laptop. */
describe('test-running rules in the shipped briefs', () => {
  test.each(files.filter(f => f !== 'research-pair.md'))('%s: coders carry the rules; reviewers run no tests (G20, P10)', file => {
    const { template } = parseTemplate(readFileSync(join(SHIPPED, file), 'utf8'));
    const coders = template!.members.filter(m => m.kind === 'developer');
    const reviewers = template!.members.filter(m => m.checks?.length && m.kind !== 'research');
    expect(coders.length).toBeGreaterThan(0);
    expect(reviewers.length).toBeGreaterThan(0);
    for (const m of coders) {
      expect(m.context, m.label).toMatch(/nohup/);
      expect(m.context, m.label).toMatch(/foreground/);
      expect(m.context, m.label).toMatch(/300000 ms/);
      expect(m.context, m.label).toMatch(/pgrep -f vitest/);
      expect(m.context, m.label).toMatch(/At most 2 full suites run at once/);
    }
    for (const m of coders) expect(m.context, m.label).toMatch(/only the files you touched/);
    for (const m of reviewers) {
      expect(m.context, m.label).not.toContain('npx vitest');
      expect(m.context, m.label).toContain('you run no tests, no suite and no base worktree');
    }
  });

  test('the bundled copy is generated from the templates (run npm run gen:templates)', () => {
    for (const f of files) expect(BUILTIN_TEMPLATES[f]).toBe(readFileSync(join(SHIPPED, f), 'utf8'));
  });
});
