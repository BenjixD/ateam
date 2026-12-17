import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { TeamStore } from '../../server/team/store';

describe('TeamStore', () => {
  let root: string;
  beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'agent-teams-store-')); });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  const write = (team: object) => {
    mkdirSync(join(root, 'teams', 't1'), { recursive: true });
    writeFileSync(join(root, 'teams', 't1', 'team.json'), JSON.stringify(team));
  };
  const member = (extra: object) => ({ id: 'reviewer', role: 'Reviews', worktree: false, checks: [], start: 'now', state: 'planned', ...extra });
  const team = (members: object[]) => ({ id: 't1', name: 'T', directory: '/tmp/t', members: [], charter: { template: 'solo-review', approval: 'orchestrator-only', retire: 'close', external: 'ask', externalTools: [], externalRead: [], destinations: {}, approvedAt: 'now', members } });

  test('a team written before the rename reads a charter member\'s agent (and its start failure\'s) as provider', () => {
    write(team([member({ agent: 'codex', startFailure: { model: 'gpt-x', agent: 'codex', reason: 'refused', at: 'now' } })]));
    const read = new TeamStore(join(root, 'teams'), undefined).get('t1')!.charter!.members[0];
    expect(read).toMatchObject({ provider: 'codex', startFailure: { model: 'gpt-x', provider: 'codex' } });
    expect(read).not.toHaveProperty('agent');
    expect(read.startFailure).not.toHaveProperty('agent');
  });

  test('provider wins over a leftover agent', () => {
    write(team([member({ provider: 'claude', agent: 'codex' })]));
    const read = new TeamStore(join(root, 'teams'), undefined).get('t1')!.charter!.members[0];
    expect(read.provider).toBe('claude');
    expect(read).not.toHaveProperty('agent');
  });

  test('retire: close, the old name of auto, is read as auto on the team and its members', () => {
    write({ ...team([member({ retire: 'close' }), member({ id: 'coder', retire: 'keep' })]), charter: { ...team([]).charter, retire: 'close', members: [member({ retire: 'close' }), member({ id: 'coder', retire: 'keep' })] } });
    const charter = new TeamStore(join(root, 'teams'), undefined).get('t1')!.charter!;
    expect(charter.retire).toBe('auto');
    expect(charter.members.map(m => m.retire)).toEqual(['auto', 'keep']);
  });

  test('a charter member\'s id, the old name of label, is read as label', () => {
    write(team([member({}), { ...member({}), id: undefined, label: 'coder' }]));
    const members = new TeamStore(join(root, 'teams'), undefined).get('t1')!.charter!.members;
    expect(members.map(m => m.label)).toEqual(['reviewer', 'coder']);
    expect(members[0]).not.toHaveProperty('id');
  });
});
