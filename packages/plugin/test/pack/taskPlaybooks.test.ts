// The task playbooks (bug fix, perf issue, refactoring): each is named by the developer block, says "team rules win", and keeps the steps that make it worth reading.
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { PACK_BLOCK_MAX_BYTES, packBlock } from '../../server/team/pack';
import { PACK_RULES } from '../../server/team/packRules';
import { HEADER, PACK, PRECEDENCE, read } from './helpers';

const NAMES = ['bug-fix', 'perf-issue', 'refactoring'] as const;
const text = (name: string) => read(join(PACK, 'playbooks', `${name}.md`));
const body = (name: string) => text(name).replace(HEADER, '').replace(/\s+/g, ' ').toLowerCase();

describe('task playbooks', () => {
  test.each(NAMES)('%s: it exists, starts with the header and "team rules win", and is named by the developer block next to the principles', name => {
    expect(existsSync(join(PACK, 'playbooks', `${name}.md`))).toBe(true);
    expect(text(name)).toMatch(HEADER);
    expect(text(name).replace(HEADER, '').split('\n')[0]).toBe(PRECEDENCE);
    expect(packBlock('developer', '/x/pack')).toContain(`${name}.md`);
    expect(packBlock('developer', '/x/pack')).toContain('/x/pack/playbooks/principles.md');
  });

  test('the pointers are in the block when the real folder fits, and the block stays within its cap', () => {
    expect(Buffer.byteLength(packBlock('developer', '/Users/someone/.config/opencode/plugins/agent-teams/pack')!, 'utf8')).toBeLessThanOrEqual(1500);
    expect(packBlock('developer', '/Users/someone/.config/opencode/plugins/agent-teams/pack')).toContain('refactoring.md');
    expect(packBlock('developer', null)).not.toContain('refactoring.md');
  });

  test('the principles pointer is never lost to the new one: at every path length where it fits alone it stays, and the task pointers are added only when they fit too (T-625)', () => {
    const lines = PACK_RULES.developer.trimEnd().split('\n');
    const taskLine = lines.find(line => line.includes('bug-fix.md'))!;
    const bytes = (text: string) => Buffer.byteLength(text, 'utf8');
    let withTask = 0;
    let principlesOnly = 0;
    for (let n = 1; n <= 400; n++) {
      const dir = `/${'x'.repeat(n)}`;
      const alone = lines.filter(line => line !== taskLine).map(line => line.split('{pack}').join(dir)).join('\n');
      const block = packBlock('developer', dir)!;
      expect(bytes(block), `${n}`).toBeLessThanOrEqual(PACK_BLOCK_MAX_BYTES);
      expect(block, `${n}`).not.toContain('{pack}');
      if (bytes(alone) <= PACK_BLOCK_MAX_BYTES) {
        expect(block, `principles pointer at ${n}`).toContain(`${dir}/playbooks/principles.md`);
        if (block.includes('bug-fix.md')) withTask++; else principlesOnly++;
      } else {
        expect(block, `${n}`).not.toContain('playbooks');
      }
      if (block.includes('bug-fix.md')) expect(block).toContain(`${dir}/playbooks/bug-fix.md, perf-issue.md, refactoring.md`);
    }
    expect(withTask).toBeGreaterThan(0);
    expect(principlesOnly).toBeGreaterThan(0);
  });

  test('bug fix: reproduce first, evidence for every line, the smallest change, verified on the same surface', () => {
    const t = body('bug-fix');
    for (const phrase of ['traces to runtime evidence', 'reproduce it yourself', 'binary-search', 'smallest change the evidence justifies', 'verify on the same surface', 'failing and then the passing repro output']) expect(t, phrase).toContain(phrase);
  });

  test('perf issue: baseline first, the seven mantras in order, the post-fix number cited', () => {
    const t = body('perf-issue');
    expect(t).toContain('capture a baseline');
    const at = ["don't do it.", "don't do it again", 'do it less', 'do it later', 'do it when nobody is waiting', 'do it concurrently', 'do it cheaper'].map(m => t.indexOf(m));
    expect(at.every(i => i >= 0)).toBe(true);
    expect([...at].sort((a, b) => a - b)).toEqual(at);
    expect(t).toContain('cite both numbers in the pr');
  });

  test('refactoring: pin the behavior before any structure moves, subtract before adding, migrate callers and delete the old api together', () => {
    const t = body('refactoring');
    for (const phrase of ['pin the behavior first', 'before any structure moves', 'subtract before you add', 'migrate every caller and delete the old api in the same change', 'no new behavior']) expect(t, phrase).toContain(phrase);
  });

  test('a sub-agent may help but nothing here tells a member to start members, run a loop, or skip our testing pattern', () => {
    for (const name of NAMES) {
      const t = body(name);
      expect(t, name).not.toMatch(/\bvitest\b|npm (run )?test|\/loop|run the (full|whole) suite|nohup/);
      expect(t, name).not.toMatch(/delegat|orchestrate|sub-orchestrator|fan[- ]?out|sub-?team|nested/);
    }
  });
});
