import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runTemplates } from '../../server/teams/command';

let root: string;
let templates: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'agent-teams-command-'));
  templates = join(root, 'user');
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe('templates command', () => {
  test('list shows every built-in with its source and description', () => {
    const { code, out } = runTemplates('list', undefined, { templates });
    expect(code).toBe(0);
    expect(out).toMatch(/^solo-review {2}\[built-in\] {2}One coder plus one reviewer/m);
  });

  test('show prints the file, an unknown name exits 1', () => {
    expect(runTemplates('show', 'solo-review', { templates }).out).toMatch(/^---\nformat: 1\nname: solo-review/);
    expect(runTemplates('show', 'nope', { templates })).toMatchObject({ code: 1, err: expect.stringMatching(/Unknown team template/) });
  });

  test('copy writes to --to, and the second time refuses without --force', () => {
    const to = join(root, 'drafts');
    const first = runTemplates('copy', 'solo-review', { templates, to });
    expect(first).toEqual({ code: 0, out: `${join(to, 'solo-review.md')}\n` });
    expect(runTemplates('copy', 'solo-review', { templates, to }).code).toBe(1);
    expect(runTemplates('copy', 'solo-review', { templates, to, force: true }).code).toBe(0);
    expect(existsSync(join(templates, 'solo-review.md'))).toBe(false);
  });

  test('a missing name or an unknown action prints the usage', () => {
    expect(runTemplates('copy', undefined, { templates }).code).toBe(2);
    expect(runTemplates('frobnicate', 'x', { templates }).err).toMatch(/^Usage:/);
  });
});
