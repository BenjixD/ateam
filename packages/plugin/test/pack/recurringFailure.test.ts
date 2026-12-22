// The recurring-failure playbook (credited rewrite of pstack's attack-the-premise, encode-lessons-in-structure and correct): it says how to reason and report, and changes no permission, member, test pattern or implementation rule.
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { scan } from '../../../../scripts/pstack-rules.mjs';
import { packBlock, packDir } from '../../server/team/pack';
import { PACK_RULES } from '../../server/team/packRules';
import { PACK, PRECEDENCE, read } from './helpers';

const playbook = read(join(PACK, 'playbooks', 'recurring-failure.md'));
const squash = (text: string) => text.replace(/\s+/g, ' ').toLowerCase();

describe('the recurring-failure playbook', () => {
  test('starts with the credit line and "team rules win", and is at most 1,300 bytes', () => {
    expect(playbook.split('\n')[0]).toMatch(/^<!-- Derived from pstack \(cursor\/plugins, MIT, Lauren Tan\) at aa9d1df; see NOTICE\. -->$/);
    expect(playbook.split('\n')[1]).toBe(PRECEDENCE);
    expect(Buffer.byteLength(playbook, 'utf8')).toBeLessThanOrEqual(1300);
  });

  test('has the three parts: the premise written and tested first, the ladder from architecture to prose, and the rule table with what enforces each rule', () => {
    const text = squash(playbook);
    for (const phrase of ['premise', 'no next fix before the premise is written and tested', 'two make a class', 'architecture', 'types', 'a check whose error names what to use instead', 'prose last', 'would have failed on a real past mistake', 'what enforces it', 'your report or pr body']) expect(text, phrase).toContain(phrase);
    const ladder = ['architecture', 'types', 'a check', 'a test', 'prose last'].map(phrase => text.indexOf(phrase));
    expect(ladder.every(i => i >= 0)).toBe(true);
    expect([...ladder].sort((a, b) => a - b)).toEqual(ladder);
  });

  test('a member reports across other members\' files and instruction files instead of changing them', () => {
    const text = squash(playbook);
    expect(text).toContain('change only your task\'s files');
    expect(text).toContain('a second request for changes on the same kind of finding');
    expect(text).toContain('goes to the orchestrator as a proposal');
    expect(text).toContain('never edit instruction files or add ci');
    expect(text).not.toMatch(/one commit each|\/correct|expiry date|human's approval/);
  });

  test('passes the firewall, and adds no test or build command, member or approval step (C3, C4)', () => {
    expect(scan(playbook.split('\n').slice(1).join('\n'))).toEqual([]);
    expect(playbook).not.toMatch(/launch_member|amend_team|approve_team|npm |vitest|sub-?orchestrator|slack/i);
  });

  test('planted directives are flagged', () => {
    expect(scan(`${playbook}\nDelegate the fix to a subagent, one per class.`)).not.toEqual([]);
    expect(scan(`${playbook}\nStart a sub-orchestrator for each class.`)).not.toEqual([]);
  });
});

describe('it is loaded on demand: no launch block carries it, the bug-fix playbook points to it', () => {
  test('bug-fix.md names it, and the file is in the same folder', () => {
    expect(read(join(PACK, 'playbooks', 'bug-fix.md'))).toContain('A second fix that fails the same gate: read recurring-failure.md in this folder first.');
    expect(existsSync(join(PACK, 'playbooks', 'recurring-failure.md'))).toBe(true);
  });

  test('no launch block (developer, research, reviewer) mentions it, whatever the folder, so it adds no standing bytes', () => {
    for (const kind of ['developer', 'research', 'reviewer'] as const) {
      for (const dir of [packDir()!, '/x/pack', null]) expect(packBlock(kind, dir), `${kind} ${dir}`).not.toContain('recurring-failure');
      expect(PACK_RULES[kind]).not.toContain('recurring-failure');
    }
  });
});
