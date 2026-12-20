// The size gate: what members read at launch stays small, and a playbook or a stray file cannot make pack/ grow unnoticed.
import { statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { PACK_RULES } from '../../server/team/packRules';
import { PACK_BLOCK_MAX_BYTES } from '../../server/team/pack';
import { HEADER, PACK, read, rel, walk } from './helpers';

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
