import { afterEach, describe, expect, test } from 'vitest';
import { approvalNote, PLUGIN_GRANT_ANCHOR, setApprovalMode, setApprovalRpc } from '../../server/team/approvalMode';
import { describeApproval } from '../../server/team/approvalClient';
import { PermissionPolicy } from '../../server/team/permissions';
import { TeamNotes } from '../../server/team/teamState';
import type { ApprovalMode } from '../../server/model';
import { hookAgent } from '../helpers/fakes';
import { charter, harness, member, type Harness } from '../helpers/tasks';

let h: Harness;
afterEach(() => h?.cleanup());

const setUp = (approval: ApprovalMode = 'orchestrator-only') => {
  h = harness(['coder-1'], [member('coder-1')]);
  h.store.update('guess', team => { team.charter = { ...charter([member('coder-1')]), approval }; });
  const notes = new TeamNotes(id => h.store.folder(id));
  const policy = new PermissionPolicy({ store: h.store });
  return { notes, policy };
};

const coder = hookAgent({ id: 'a-coder-1', provider: 'claude-team', metadata: { team: { id: 'Guess', label: 'coder-1' } } });
let n = 0;
const shell = () => ({ id: `req_${++n}`, provider: 'claude', name: 'Bash', kind: 'tool', input: { command: 'npm test' } }) as never;

describe('changing the approval mode of a running team', () => {
  test('the next request a member raises is decided under the new mode, and the one before under the old', async () => {
    const { notes, policy } = setUp('orchestrator-only');
    expect((await policy.onPermission(h.paseo.api, coder, shell()))?.action).toBe('allow');

    setApprovalMode(h.store, notes, 'guess', 'everywhere');
    expect(h.team().charter?.approval).toBe('everywhere');
    const asked = await policy.onPermission(h.paseo.api, coder, shell());
    expect(asked?.action).toBe('user');
    expect(asked?.reason).toMatch(/^everywhere/);

    setApprovalMode(h.store, notes, 'guess', 'approve-all', { confirmApproveAll: true });
    const allowed = await policy.onPermission(h.paseo.api, coder, shell());
    expect(allowed).toMatchObject({ action: 'allow', reason: 'approve-all' });

    setApprovalMode(h.store, notes, 'guess', 'orchestrator-only');
    expect((await policy.onPermission(h.paseo.api, coder, shell()))?.reason).toMatch(/^orchestrator-only/);
  });

  test('switching to everywhere drops what the plugin kept on its own, never what the user allowed, and says so', async () => {
    const { notes, policy } = setUp('orchestrator-only');
    await policy.onPermission(h.paseo.api, coder, shell());
    expect(h.team().actionGrants?.map(g => g.anchor)).toEqual([PLUGIN_GRANT_ANCHOR]);
    h.store.update('guess', team => { team.actionGrants!.push({ label: 'coder-1', agentId: 'a-coder-1', tool: 'Bash', key: 'make lint', grantedAt: 'now', anchor: 'msg_user' }); });

    setApprovalMode(h.store, notes, 'guess', 'everywhere');
    expect(h.team().actionGrants?.map(g => g.key)).toEqual(['make lint']);
    expect((await policy.onPermission(h.paseo.api, coder, shell()))?.action).toBe('user');
    expect(notes.read('guess').decisions.map(d => d.text)).toEqual([approvalNote('orchestrator-only', 'everywhere', 1)]);
    expect(approvalNote('orchestrator-only', 'everywhere', 1)).toContain('1 allow the plugin had kept on its own for members was dropped');
  });

  test('an allow still being answered when the team switches to everywhere keeps nothing: the next request asks', async () => {
    const { notes, policy } = setUp('orchestrator-only');
    let release!: () => void;
    let entered!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const answering = new Promise<void>(resolve => { entered = resolve; });
    const api = h.paseo.api;
    const slow = { ...api, agents: { ...api.agents, ref: (id: string) => { const ref = api.agents.ref(id); return { ...ref, respondToPermission: async (input: never) => { entered(); await gate; return ref.respondToPermission(input); } }; } } } as typeof api;

    const inFlight = policy.onPermission(slow, coder, shell());
    await answering;
    setApprovalMode(h.store, notes, 'guess', 'everywhere');
    release();
    expect((await inFlight)?.action).toBe('allow');

    expect(h.team().actionGrants ?? []).toEqual([]);
    expect((await policy.onPermission(h.paseo.api, coder, shell()))?.action).toBe('user');
  });

  test('it is written to the team record (so a restart keeps it) and logged as a team note', () => {
    const { notes } = setUp('orchestrator-only');
    expect(setApprovalMode(h.store, notes, 'guess', 'everywhere')).toEqual({ team: h.team().name, from: 'orchestrator-only', to: 'everywhere', changed: true });
    expect(h.store.get('guess')?.charter?.approval).toBe('everywhere');
    expect(h.team().charter?.members).toHaveLength(1);
    const decisions = new TeamNotes(id => h.store.folder(id)).read('guess').decisions;
    expect(decisions.map(d => d.text)).toEqual([approvalNote('orchestrator-only', 'everywhere')]);
    expect(decisions[0].needsUser).toBeUndefined();
  });

  test('approve-all is refused without the user\'s yes, and nothing changes or is noted', () => {
    const { notes } = setUp('orchestrator-only');
    expect(() => setApprovalMode(h.store, notes, 'guess', 'approve-all')).toThrow(/needs the user's yes/);
    expect(() => setApprovalMode(h.store, notes, 'guess', 'approve-all', { confirmApproveAll: false })).toThrow(/needs the user's yes/);
    expect(h.team().charter?.approval).toBe('orchestrator-only');
    expect(notes.read('guess').decisions).toEqual([]);
  });

  test('the mode it already has changes and records nothing', () => {
    const { notes } = setUp('everywhere');
    expect(setApprovalMode(h.store, notes, 'guess', 'everywhere')).toMatchObject({ changed: false, from: 'everywhere', to: 'everywhere' });
    expect(notes.read('guess').decisions).toEqual([]);
  });

  test('an unknown team, an ended team and a team with no charter are refused', () => {
    const { notes } = setUp();
    expect(() => setApprovalMode(h.store, notes, 'nope', 'everywhere')).toThrow(/No team nope/);
    h.store.update('guess', team => { delete team.charter; });
    expect(() => setApprovalMode(h.store, notes, 'guess', 'everywhere')).toThrow(/no approved charter/);
    h.store.update('guess', team => { team.charter = charter([member('coder-1')]); team.endedAt = 'then'; });
    expect(() => setApprovalMode(h.store, notes, 'guess', 'everywhere')).toThrow(/has ended/);
  });

  test('a failing note leaves the change in place', () => {
    const { notes } = setUp();
    const logs: string[] = [];
    const broken = { apply: () => { throw new Error('disk full'); } };
    expect(setApprovalMode(h.store, broken, 'guess', 'everywhere', { log: m => logs.push(m) }).changed).toBe(true);
    expect(h.team().charter?.approval).toBe('everywhere');
    expect(logs[0]).toMatch(/disk full/);
    void notes;
  });

  test('the RPC takes only the three modes', () => {
    expect(setApprovalRpc.input.safeParse({ project: 't', mode: 'everywhere' }).success).toBe(true);
    expect(setApprovalRpc.input.safeParse({ project: 't', mode: 'yolo' }).success).toBe(false);
  });

  test('the CLI says what changed and when it applies', () => {
    expect(describeApproval({ team: 'T', from: 'orchestrator-only', to: 'everywhere', changed: true })).toBe('T: approval mode orchestrator-only -> everywhere. It applies to the next request a member raises.\n');
    expect(describeApproval({ team: 'T', from: 'everywhere', to: 'everywhere', changed: false })).toBe('T: approval mode is already everywhere.\n');
  });
});
