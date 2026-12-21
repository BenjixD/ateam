// The size gate: what members read at launch stays small, and a playbook or a stray file cannot make pack/ grow unnoticed.
import { statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { PACK_RULES } from '../../server/team/packRules';
import { PACK_BLOCK_MAX_BYTES, packBlock, packDir } from '../../server/team/pack';
import { HEADER, KINDS, PACK, PRECEDENCE, read, rel, walk } from './helpers';

const bytes = (text: string) => Buffer.byteLength(text, 'utf8');
const BUDGET = { developer: PACK_BLOCK_MAX_BYTES, reviewer: 1000, research: 1200 } as const;
const RULES_TOTAL = 3700;
const PLAYBOOK = 3500;
const PACK_TOTAL = 20_000;

describe('size gate', () => {
  test.each(Object.entries(BUDGET))('the %s block is at most %i bytes (header line left out, as it is injected)', (kind, max) => {
    const file = read(join(PACK, 'rules', `${kind}.md`));
    expect(file).toMatch(HEADER);
    expect(PACK_RULES[kind as keyof typeof PACK_RULES]).toBe(file.replace(HEADER, ''));
    expect(bytes(PACK_RULES[kind as keyof typeof PACK_RULES])).toBeLessThanOrEqual(max);
  });

  test(`the three blocks together are at most ${RULES_TOTAL} bytes`, () => {
    expect(Object.values(PACK_RULES).reduce((sum, text) => sum + bytes(text), 0)).toBeLessThanOrEqual(RULES_TOTAL);
  });

  test(`each playbook is at most ${PLAYBOOK} bytes, and pack/ as a whole at most ${PACK_TOTAL}`, () => {
    const files = walk(PACK);
    const big = files.filter(file => file.includes('/playbooks/') && statSync(file).size > PLAYBOOK).map(rel);
    expect(big).toEqual([]);
    expect(files.reduce((sum, file) => sum + statSync(file).size, 0)).toBeLessThanOrEqual(PACK_TOTAL);
  });
});

describe('size gate on the expanded block (what is rendered into the prompt, not the template)', () => {
  const nested = (parts: number[], tail = 'pack') => `/${parts.map(n => 'd'.repeat(n)).join('/')}/${tail}`;
  const paths: Array<[string, string]> = [
    ['this checkout', packDir()!],
    ['a short path', '/p'],
    ['a 120-character path', `/${'x'.repeat(120)}/pack`],
    ['two 180-character components (a valid nested install, 366 bytes)', nested([180, 180])],
    ['the longest a path can be (4096 bytes)', nested([255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 120])],
    ['multi-byte characters (bytes, not characters)', `/${'é'.repeat(90)}/${'日'.repeat(60)}/pack`],
  ];

  test.each(paths)('%s: every kind is at most the cap in bytes, and the rules are never cut', (_name, dir) => {
    for (const kind of KINDS) {
      const block = packBlock(kind, dir)!;
      expect(bytes(block), kind).toBeLessThanOrEqual(PACK_BLOCK_MAX_BYTES);
      expect(block).not.toContain('{pack}');
      expect(block.startsWith(PRECEDENCE)).toBe(true);
      for (const line of PACK_RULES[kind].trimEnd().split('\n').filter(line => !line.includes('{pack}'))) expect(block, line).toContain(line);
    }
  });

  test('the playbook pointers are kept when they fit, and dropped whole (never half a path) when they do not', () => {
    const fits = packBlock('developer', '/x/pack')!;
    expect(fits).toContain('/x/pack/playbooks/principles.md');
    const long = packBlock('developer', nested([180, 180]))!;
    expect(long).not.toContain('playbooks');
    expect(long).not.toContain('ddd');
    expect(packBlock('research', nested([180, 180]))).not.toContain('forensics');
  });

  test('the real block of this checkout is within the cap whatever its path is (pointers are kept only when they fit)', () => {
    for (const kind of KINDS) expect(bytes(packBlock(kind, packDir())!)).toBeLessThanOrEqual(PACK_BLOCK_MAX_BYTES);
  });

  test('a short, controlled path keeps the pointers (not dependent on where this checkout lives)', () => {
    expect(packBlock('developer', '/opt/at/pack')).toContain('/opt/at/pack/playbooks/principles.md');
    expect(packBlock('research', '/opt/at/pack')).toContain('/opt/at/pack/playbooks/runtime-forensics.md');
  });
});
