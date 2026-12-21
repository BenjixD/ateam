// The rules block in a member's first prompt: which kinds get it, how big it is, where the playbook pointers go (G: pstack P0).
import { afterEach, describe, expect, test } from 'vitest';
import { PACK_RULES } from '../../server/team/packRules';
import { PACK_BLOCK_MAX_BYTES, packBlock, packDir, packKindOf } from '../../server/team/pack';
import { launchMemberTool } from '../../server/team/launch';
import { hookAgent } from '../helpers/fakes';
import { harness, member, type Harness } from '../helpers/tasks';
import { KINDS, PRECEDENCE } from './helpers';

const bytes = (text: string) => Buffer.byteLength(text, 'utf8');
let h: Harness;
afterEach(() => h?.cleanup());

describe('the block for a member kind', () => {
  test('developer, reviewer and research get one; every other kind gets none', () => {
    expect(KINDS.map(kind => packBlock(kind, '/p'))).toSatisfy((blocks: Array<string | undefined>) => blocks.every(b => b?.startsWith(PRECEDENCE)));
    expect(packBlock(undefined)).toBeUndefined();
    expect(packBlock('communicator' as never)).toBeUndefined();
    expect(packKindOf({ label: 'coder-2' })).toBe('developer');
    expect(packKindOf({ label: 'reviewer-sol' })).toBe('reviewer');
    expect(packKindOf({ label: 'researcher' })).toBe('research');
    expect(packKindOf({ label: 'watcher' })).toBeUndefined();
    expect(packKindOf({ label: 'comms' , kind: 'communicator' })).toBeUndefined();
    expect(packKindOf({ label: 'orchestrator' })).toBeUndefined();
    expect(packKindOf({ label: 'helper', role: 'does things' })).toBeUndefined();
  });

  test('{pack} becomes the folder of the playbooks; without the folder the lines that point there are dropped and the rest stays', () => {
    const withDir = packBlock('research', '/x/pack')!;
    expect(withDir).toContain('/x/pack/playbooks/runtime-forensics.md');
    expect(withDir).not.toContain('{pack}');
    const without = packBlock('research', null)!;
    expect(without).not.toContain('{pack}');
    expect(without).not.toContain('playbooks');
    expect(without).toContain('never runs tests or builds');
    expect(packBlock('developer', null)).toContain('Verification');
  });

  test('the playbooks it names exist in this checkout', () => {
    const dir = packDir();
    expect(dir).toBeDefined();
    for (const kind of KINDS) {
      for (const [, name] of packBlock(kind, dir)!.matchAll(/playbooks\/([\w-]+\.md)/g)) expect(() => require('node:fs').statSync(`${dir}/playbooks/${name}`)).not.toThrow();
    }
  });

  test(`at most ${PACK_BLOCK_MAX_BYTES} bytes, even with a long path`, () => {
    for (const kind of KINDS) {
      expect(bytes(packBlock(kind, `/${'x'.repeat(120)}/pack`)!)).toBeLessThanOrEqual(PACK_BLOCK_MAX_BYTES);
      expect(bytes(packBlock(kind)!)).toBeLessThanOrEqual(PACK_BLOCK_MAX_BYTES);
    }
  });
});

describe('launch_member puts it in the first prompt', () => {
  const launch = async (label: string) => {
    const tool = launchMemberTool({ store: h.store, tasks: h.service, recordedWithinMs: 20, sleep: async () => {} });
    const agent = hookAgent({ id: 'a-orchestrator', metadata: { team: { id: 'Guess', label: 'orchestrator' } } });
    const result = await tool.execute(tool.input.parse({ member: label }), { agent, paseo: h.paseo.api, signal: new AbortController().signal });
    expect(result.isError).toBeUndefined();
    return ((h.paseo.calls.agentCreate as any[]).at(-1)).prompt as string;
  };

  test('a developer gets the block right after the line that says who it is; the playbook path is a real folder', async () => {
    h = harness([], [member('coder', { role: 'codes', state: 'planned' }), member('reviewer-x', { role: 'reviews', state: 'planned' }), member('comms', { role: 'posts', kind: 'communicator', state: 'planned' })]);
    const prompt = await launch('coder');
    const [first, second] = prompt.split('\n\n');
    expect(first).toMatch(/^You are coder on /);
    expect(second.startsWith(PRECEDENCE)).toBe(true);
    expect(prompt).toContain(`${packDir()}/playbooks/principles.md`);
    expect(prompt).not.toContain('{pack}');
    expect(prompt).not.toContain('Derived from pstack');
    expect((await launch('reviewer-x'))).toContain("Nothing merges without a reviewer's approval");
    expect((await launch('comms'))).not.toContain(PRECEDENCE);
  });
});

test('the generated file holds exactly the three kinds', () => {
  expect(Object.keys(PACK_RULES).sort()).toEqual([...KINDS]);
});
