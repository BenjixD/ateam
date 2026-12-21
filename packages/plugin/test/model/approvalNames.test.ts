import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { APPROVAL_ALIASES, APPROVAL_MODES, APPROVAL_TEXT, readApproval, readStoredApproval, type ApprovalMode } from '../../server/model';
import { setApprovalMode, setApprovalRpc } from '../../server/team/approvalMode';
import { decide, rulesOf } from '../../server/team/policy';
import { TeamStore } from '../../server/team/store';
import { parseTemplate } from '../../server/teams/format';
import { charter, member } from '../helpers/tasks';

// The old names of the approval modes are aliases (the one map is server/model/approvalNames.ts): read wherever a mode is read, never written.
const OLD: Array<[string, ApprovalMode]> = [['approve-all', 'autopilot'], ['orchestrator-only', 'supervised'], ['everywhere', 'manual']];

describe('approval mode names', () => {
  test('the alias map has exactly the three old names, and the modes are listed in the order and with the descriptions the user chose', () => {
    expect(Object.entries(APPROVAL_ALIASES)).toEqual(OLD);
    expect(APPROVAL_MODES).toEqual(['autopilot', 'supervised', 'manual']);
    expect(APPROVAL_MODES.map(mode => APPROVAL_TEXT[mode])).toEqual([
      { label: 'Autopilot', meaning: '(auto approvals)' },
      { label: 'Supervised', meaning: '(auto approvals for members only)' },
      { label: 'Manual', meaning: '(manual approvals needed)' },
    ]);
  });

  test.each(OLD)('%s is read as %s, and the new name as itself', (old, now) => {
    expect(readApproval(old)).toBe(now);
    expect(readApproval(now)).toBe(now);
  });

  test('anything else is not a mode', () => {
    for (const value of ['yolo', '', undefined, null, 3]) expect(readApproval(value)).toBeUndefined();
  });
});

describe('a charter that says an old name', () => {
  let root: string;
  beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'agent-teams-store-')); });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  const file = () => join(root, 'teams', 't1', 'team.json');
  const write = (approval: string) => {
    mkdirSync(join(root, 'teams', 't1'), { recursive: true });
    writeFileSync(file(), JSON.stringify({ id: 't1', name: 'T', directory: '/tmp/t', members: [], charter: { template: 'solo-review', approval, retire: 'auto', external: 'ask', externalTools: [], externalRead: [], destinations: {}, approvedAt: 'now', members: [] } }));
  };

  test.each(OLD)('team.json with %s loads as %s, and the file is not rewritten by loading it', (old, now) => {
    write(old);
    const before = readFileSync(file(), 'utf8');
    expect(new TeamStore(join(root, 'teams'), undefined).get('t1')!.charter!.approval).toBe(now);
    expect(readFileSync(file(), 'utf8')).toBe(before);
  });

  test.each(OLD)('the policy decides under %s as under %s', (old, now) => {
    const request = { name: 'Bash', kind: 'tool', input: { command: 'npm test' } } as never;
    const rules = rulesOf({ ...charter([member('coder-1')]), approval: old as never });
    expect(rules.approval).toBe(now);
    const who = { provider: 'claude', policyClass: 'member' } as const;
    expect(decide(request, who, rules)).toEqual(decide(request, who, rulesOf({ ...charter([member('coder-1')]), approval: now })));
  });

  test.each(OLD)('a template file with approval: %s parses as %s', (old, now) => {
    const parsed = parseTemplate(`---\nformat: 1\nname: t\ndescription: d\napproval: ${old}\n---\n## a\nrole: x\n`);
    expect(parsed.errors).toEqual([]);
    expect(parsed.template?.approval).toBe(now);
  });

  test.each(OLD)('the command and the RPC accept %s and set %s', (old, now) => {
    expect(setApprovalRpc.input.safeParse({ project: 't1', mode: old }).success).toBe(true);
    write('supervised');
    const store = new TeamStore(join(root, 'teams'), undefined);
    const change = setApprovalMode(store, { apply: () => undefined as never }, 't1', old as never, { confirmAutopilot: true });
    expect(change.to).toBe(now);
    expect(store.get('t1')!.charter!.approval).toBe(now);
    expect(JSON.parse(readFileSync(file(), 'utf8')).charter.approval).toBe(now);
  });

  test('a mode that is neither is refused, naming the three', () => {
    write('supervised');
    const store = new TeamStore(join(root, 'teams'), undefined);
    expect(() => setApprovalMode(store, { apply: () => undefined as never }, 't1', 'yolo' as never)).toThrow('The mode is autopilot, supervised, manual (not "yolo")');
  });
});

// `automatic` was written to team.json by a short-lived build for what is `autopilot`. It is read from stored state only: never a name, an alias, or something a person or a tool can set.
describe('a stored mode of automatic', () => {
  let root: string;
  beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'agent-teams-store-')); });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  const file = () => join(root, 'teams', 't1', 'team.json');
  const write = (approval: string) => {
    mkdirSync(join(root, 'teams', 't1'), { recursive: true });
    writeFileSync(file(), JSON.stringify({ id: 't1', name: 'T', directory: '/tmp/t', members: [], charter: { template: 'solo-review', approval, retire: 'auto', external: 'ask', externalTools: [], externalRead: [], destinations: {}, approvedAt: 'now', members: [] } }));
  };
  const who = { provider: 'claude', policyClass: 'member' } as const;
  const request = { name: 'Bash', kind: 'tool', input: { command: 'rm -rf build' } } as never;

  test('the stored reader takes it as autopilot and the others as readApproval does', () => {
    expect(readStoredApproval('automatic')).toBe('autopilot');
    for (const value of [...APPROVAL_MODES, ...Object.keys(APPROVAL_ALIASES)]) expect(readStoredApproval(value)).toBe(readApproval(value));
    for (const value of ['Automatic', ' automatic', 'automatic ', 'auto', 'yolo', '', undefined, null, 3]) expect(readStoredApproval(value)).toBeUndefined();
  });

  test('it is not a mode name, an alias, a command, or a template value', () => {
    expect(readApproval('automatic')).toBeUndefined();
    expect(Object.keys(APPROVAL_ALIASES)).not.toContain('automatic');
    expect(APPROVAL_MODES as readonly string[]).not.toContain('automatic');
    expect(setApprovalRpc.input.safeParse({ project: 't1', mode: 'automatic' }).success).toBe(false);
    write('supervised');
    const store = new TeamStore(join(root, 'teams'), undefined);
    expect(() => setApprovalMode(store, { apply: () => undefined as never }, 't1', 'automatic' as never, { confirmAutopilot: true })).toThrow('not "automatic"');
    expect(store.get('t1')!.charter!.approval).toBe('supervised');
    const parsed = parseTemplate('---\nformat: 1\nname: t\ndescription: d\napproval: automatic\n---\n## a\nrole: x\n');
    expect(parsed.errors).not.toEqual([]);
  });

  test('team.json with automatic loads as autopilot, and the file is not rewritten by loading it', () => {
    write('automatic');
    const before = readFileSync(file(), 'utf8');
    expect(new TeamStore(join(root, 'teams'), undefined).get('t1')!.charter!.approval).toBe('autopilot');
    expect(readFileSync(file(), 'utf8')).toBe(before);
  });

  test('the policy decides under a stored automatic as under autopilot, not as under the default', () => {
    const stored = rulesOf({ ...charter([member('coder-1')]), approval: 'automatic' as never });
    expect(stored.approval).toBe('autopilot');
    expect(decide(request, who, stored)).toEqual(decide(request, who, rulesOf({ ...charter([member('coder-1')]), approval: 'autopilot' })));
    expect(decide(request, who, stored)).not.toEqual(decide(request, who, rulesOf({ ...charter([member('coder-1')]), approval: 'supervised' })));
  });

  test('changing the mode of a team that stores automatic reports autopilot as the mode it came from', () => {
    write('automatic');
    const store = new TeamStore(join(root, 'teams'), undefined);
    const change = setApprovalMode(store, { apply: () => undefined as never }, 't1', 'manual', {});
    expect(change.from).toBe('autopilot');
    expect(JSON.parse(readFileSync(file(), 'utf8')).charter.approval).toBe('manual');
  });
});
