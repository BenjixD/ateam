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

const setUp = (approval: ApprovalMode = 'supervised') => {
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
    const { notes, policy } = setUp('supervised');
    expect((await policy.onPermission(h.paseo.api, coder, shell()))?.action).toBe('allow');

    setApprovalMode(h.store, notes, 'guess', 'manual');
    expect(h.team().charter?.approval).toBe('manual');
    const asked = await policy.onPermission(h.paseo.api, coder, shell());
    expect(asked?.action).toBe('user');
    expect(asked?.reason).toMatch(/^manual/);

    setApprovalMode(h.store, notes, 'guess', 'autopilot', { confirmAutopilot: true });
    const allowed = await policy.onPermission(h.paseo.api, coder, shell());
    expect(allowed).toMatchObject({ action: 'allow', reason: 'autopilot' });

    setApprovalMode(h.store, notes, 'guess', 'supervised');
    expect((await policy.onPermission(h.paseo.api, coder, shell()))?.reason).toMatch(/^supervised/);
  });

  test('through the RPC only a change to a stricter mode goes through: every widening is refused, with nothing changed, and says where to go', () => {
    const { notes } = setUp('supervised');
    expect(() => setApprovalMode(h.store, notes, 'guess', 'autopilot', { viaRpc: true, confirmAutopilot: true })).toThrow(/tell the orchestrator "set permissions to autopilot"/);
    expect(h.team().charter?.approval).toBe('supervised');
    expect(setApprovalMode(h.store, notes, 'guess', 'manual', { viaRpc: true }).changed).toBe(true);
    for (const wider of ['supervised', 'autopilot'] as const) expect(() => setApprovalMode(h.store, notes, 'guess', wider, { viaRpc: true, confirmAutopilot: true }), wider).toThrow(/needs the user's own words/);
    expect(h.team().charter?.approval).toBe('manual');
    expect(setApprovalMode(h.store, notes, 'guess', 'manual', { viaRpc: true }).changed).toBe(false);
    expect(notes.read('guess').decisions).toHaveLength(1);
    expect(setApprovalMode(h.store, notes, 'guess', 'supervised').changed).toBe(true);
    expect(setApprovalRpc.input.parse({ project: 'p', mode: 'manual', confirmAutopilot: true }).project).toBe('p');
  });

  test('switching to manual drops what the plugin kept on its own, never what the user allowed, and says so', async () => {
    const { notes, policy } = setUp('supervised');
    await policy.onPermission(h.paseo.api, coder, shell());
    expect(h.team().actionGrants?.map(g => g.anchor)).toEqual([PLUGIN_GRANT_ANCHOR]);
    h.store.update('guess', team => { team.actionGrants!.push({ label: 'coder-1', agentId: 'a-coder-1', tool: 'Bash', key: 'make lint', grantedAt: 'now', anchor: 'msg_user' }); });

    setApprovalMode(h.store, notes, 'guess', 'manual');
    expect(h.team().actionGrants?.map(g => g.key)).toEqual(['make lint']);
    expect((await policy.onPermission(h.paseo.api, coder, shell()))?.action).toBe('user');
    expect(notes.read('guess').decisions.map(d => d.text)).toEqual([approvalNote('supervised', 'manual', 1)]);
    expect(approvalNote('supervised', 'manual', 1)).toContain('1 allow the plugin had kept on its own for members was dropped');
  });

  test('an allow still being answered when the team switches to manual keeps nothing: the next request asks', async () => {
    const { notes, policy } = setUp('supervised');
    let release!: () => void;
    let entered!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const answering = new Promise<void>(resolve => { entered = resolve; });
    const api = h.paseo.api;
    const slow = { ...api, agents: { ...api.agents, ref: (id: string) => { const ref = api.agents.ref(id); return { ...ref, respondToPermission: async (input: never) => { entered(); await gate; return ref.respondToPermission(input); } }; } } } as typeof api;

    const inFlight = policy.onPermission(slow, coder, shell());
    await answering;
    setApprovalMode(h.store, notes, 'guess', 'manual');
    release();
    expect((await inFlight)?.action).toBe('allow');

    expect(h.team().actionGrants ?? []).toEqual([]);
    expect((await policy.onPermission(h.paseo.api, coder, shell()))?.action).toBe('user');
  });

  test('it is written to the team record (so a restart keeps it) and logged as a team note', () => {
    const { notes } = setUp('supervised');
    expect(setApprovalMode(h.store, notes, 'guess', 'manual')).toEqual({ team: h.team().name, from: 'supervised', to: 'manual', changed: true });
    expect(h.store.get('guess')?.charter?.approval).toBe('manual');
    expect(h.team().charter?.members).toHaveLength(1);
    const decisions = new TeamNotes(id => h.store.folder(id)).read('guess').decisions;
    expect(decisions.map(d => d.text)).toEqual([approvalNote('supervised', 'manual')]);
    expect(decisions[0].needsUser).toBeUndefined();
  });

  test('autopilot is refused without the user\'s yes, and nothing changes or is noted', () => {
    const { notes } = setUp('supervised');
    expect(() => setApprovalMode(h.store, notes, 'guess', 'autopilot')).toThrow(/needs the user's yes/);
    expect(() => setApprovalMode(h.store, notes, 'guess', 'autopilot', { confirmAutopilot: false })).toThrow(/needs the user's yes/);
    expect(h.team().charter?.approval).toBe('supervised');
    expect(notes.read('guess').decisions).toEqual([]);
  });

  test('the mode it already has changes and records nothing', () => {
    const { notes } = setUp('manual');
    expect(setApprovalMode(h.store, notes, 'guess', 'manual')).toMatchObject({ changed: false, from: 'manual', to: 'manual' });
    expect(notes.read('guess').decisions).toEqual([]);
  });

  test('an unknown team, an ended team and a team with no charter are refused', () => {
    const { notes } = setUp();
    expect(() => setApprovalMode(h.store, notes, 'nope', 'manual')).toThrow(/No team nope/);
    h.store.update('guess', team => { delete team.charter; });
    expect(() => setApprovalMode(h.store, notes, 'guess', 'manual')).toThrow(/no approved charter/);
    h.store.update('guess', team => { team.charter = charter([member('coder-1')]); team.endedAt = 'then'; });
    expect(() => setApprovalMode(h.store, notes, 'guess', 'manual')).toThrow(/has ended/);
  });

  test('a failing note leaves the change in place', () => {
    const { notes } = setUp();
    const logs: string[] = [];
    const broken = { apply: () => { throw new Error('disk full'); } };
    expect(setApprovalMode(h.store, broken, 'guess', 'manual', { log: m => logs.push(m) }).changed).toBe(true);
    expect(h.team().charter?.approval).toBe('manual');
    expect(logs[0]).toMatch(/disk full/);
    void notes;
  });

  test('the RPC takes only the three modes', () => {
    expect(setApprovalRpc.input.safeParse({ project: 't', mode: 'manual' }).success).toBe(true);
    expect(setApprovalRpc.input.safeParse({ project: 't', mode: 'yolo' }).success).toBe(false);
  });

  test('the CLI says what changed and when it applies', () => {
    expect(describeApproval({ team: 'T', from: 'supervised', to: 'manual', changed: true })).toBe('T: approval mode supervised -> manual. It applies to the next request a member raises.\n');
    expect(describeApproval({ team: 'T', from: 'manual', to: 'manual', changed: false })).toBe('T: approval mode is already manual.\n');
  });
});
