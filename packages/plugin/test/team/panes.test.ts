// A member's pane: opened again when its agent is back and the recorded pane is not in `pane list`; once per plugin start for
// every member whose agent is up; also after a reload that healed a dead agent.
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { Health } from '../../server/team/health';
import { Panes } from '../../server/team/panes';
import { WindowManager } from '../../server/team/windows';
import { harness, member, type Harness } from '../helpers/tasks';

let h: Harness;
let live: Set<string> | undefined;
let opened: Array<{ agentId: string; group: string; title: string; cwd: string }>;
let panes: Panes;
let setting: boolean;
let clock: number;

const windows = {
  list: async () => live,
  open: async (_paseo: unknown, request: { agentId: string; group: string; title: string; cwd: string }) => {
    opened.push(request);
    const id = `pane-${opened.length}`;
    live?.add(id);
    return id;
  },
};
const entry = (label = 'coder') => h.store.get('guess')!.members.find(m => m.label === label)!;
const recorded = (label = 'coder') => entry(label).paneSessionId;

beforeEach(() => {
  h = harness(['coder', 'reviewer'], [member('coder', { state: 'active' }), member('reviewer', { state: 'active' })]);
  h.paseo.addAgent('a-orchestrator');
  h.paseo.addAgent('a-coder').cwd = '/agent/cwd';
  h.paseo.addAgent('a-reviewer');
  // adopted by default (the usual team); the spawned-orchestrator tests take the adoption away
  h.store.update('guess', team => { team.orchestrator = { sessionId: 'ses_user', agentId: 'a-orchestrator', serverId: 'srv_1', adoptedAt: 'now' }; });
  live = new Set();
  opened = [];
  setting = true;
  clock = 1_000_000;
  panes = new Panes({ store: h.store, windows: windows as never, openPanes: async () => setting, now: () => clock });
});
afterEach(() => h?.cleanup());

describe('ensure', () => {
  test('a member with no pane gets one, recorded on the roster and in the agent\'s metadata', async () => {
    const result = await panes.ensure(h.paseo.api, h.team(), entry());
    expect(result).toEqual({ paneId: 'pane-1', opened: true });
    expect(opened).toEqual([{ agentId: 'a-coder', group: 'guess', title: 'coder', cwd: '/agent/cwd' }]);
    expect(recorded()).toBe('pane-1');
    expect(h.paseo.agents.get('a-coder')!.metadata).toMatchObject({ team: { paneSessionId: 'pane-1' } });
  });

  test('the worktree is where the pane opens, before the agent\'s directory and the team\'s', async () => {
    h.store.update('guess', team => { team.members.find(m => m.label === 'coder')!.worktree = { path: '/wt/coder', branch: 'b', repo: '/repo' }; });
    await panes.ensure(h.paseo.api, h.team(), entry());
    expect(opened[0].cwd).toBe('/wt/coder');
    await panes.ensure(h.paseo.api, h.team(), entry('reviewer'));
    expect(opened[1].cwd).toBe('/repo');
  });

  test('a recorded pane that pane list still shows is kept', async () => {
    live = new Set(['pane-old']);
    h.store.update('guess', team => { team.members.find(m => m.label === 'coder')!.paneSessionId = 'pane-old'; });
    expect(await panes.ensure(h.paseo.api, h.team(), entry())).toEqual({ paneId: 'pane-old', opened: false });
    expect(opened).toEqual([]);
  });

  test('a recorded pane that pane list does not show is stale: a new one is opened and recorded', async () => {
    h.store.update('guess', team => { team.members.find(m => m.label === 'coder')!.paneSessionId = 'pane-gone'; });
    expect(await panes.ensure(h.paseo.api, h.team(), entry())).toEqual({ paneId: 'pane-1', opened: true });
    expect(recorded()).toBe('pane-1');
  });

  test('when the list cannot be read, a recorded pane is believed and none is opened beside it; with none recorded, one is tried', async () => {
    live = undefined;
    h.store.update('guess', team => { team.members.find(m => m.label === 'coder')!.paneSessionId = 'pane-old'; });
    expect(await panes.ensure(h.paseo.api, h.team(), entry())).toEqual({ paneId: 'pane-old', opened: false });
    expect(opened).toEqual([]);
    expect(await panes.ensure(h.paseo.api, h.team(), entry('reviewer'))).toMatchObject({ opened: true });
  });

  test('force opens one whatever is recorded (a resume: its old pane closed with it)', async () => {
    live = new Set(['pane-old']);
    h.store.update('guess', team => { team.members.find(m => m.label === 'coder')!.paneSessionId = 'pane-old'; });
    expect(await panes.ensure(h.paseo.api, h.team(), entry(), { force: true, cwd: '/wt/again' })).toMatchObject({ opened: true });
    expect(opened[0].cwd).toBe('/wt/again');
  });

  test('no pane for a non-opencode member, a remote one, an adopted orchestrator, or when the setting says no', async () => {
    h.store.update('guess', team => {
      team.members.find(m => m.label === 'coder')!.provider = 'claude';
      team.members.find(m => m.label === 'reviewer')!.serverId = 'srv_remote';
    });
    expect(await panes.ensure(h.paseo.api, h.team(), entry())).toBeUndefined();
    expect(await panes.ensure(h.paseo.api, h.team(), entry('reviewer'))).toBeUndefined();
    expect(await panes.ensure(h.paseo.api, h.team(), entry('orchestrator'))).toBeUndefined();
    h.store.update('guess', team => { team.members.find(m => m.label === 'coder')!.provider = 'opencode'; });
    setting = false;
    expect(await panes.ensure(h.paseo.api, h.team(), entry())).toBeUndefined();
    expect(opened).toEqual([]);
  });

  test('two calls at once open one pane', async () => {
    const [a, b] = await Promise.all([panes.ensure(h.paseo.api, h.team(), entry()), panes.ensure(h.paseo.api, h.team(), entry())]);
    expect(opened).toHaveLength(1);
    expect(a).toEqual(b);
  });

  test('a pane that cannot be opened is no error for the caller', async () => {
    panes = new Panes({ store: h.store, windows: { list: async () => live, open: async () => { throw new Error('iTerm is not running'); } } as never });
    expect(await panes.ensure(h.paseo.api, h.team(), entry())).toBeUndefined();
  });
});

describe('the sweep when the plugin starts', () => {
  test('every member whose agent is up and whose pane is gone gets one, once', async () => {
    h.store.update('guess', team => { team.members.find(m => m.label === 'reviewer')!.paneSessionId = 'pane-gone'; });
    live = new Set(['pane-live']);
    h.store.update('guess', team => { team.members.find(m => m.label === 'coder')!.paneSessionId = 'pane-live'; });
    expect(await panes.sweepOnce(h.paseo.api)).toEqual(['guess/reviewer']);
    expect(opened.map(o => o.title)).toEqual(['reviewer']);
    expect(await panes.sweepOnce(h.paseo.api)).toEqual([]);
    expect(opened).toHaveLength(1);
  });

  test('a member whose agent is closed or archived is left to the health check', async () => {
    h.paseo.agents.get('a-coder')!.status = 'closed';
    h.paseo.agents.get('a-reviewer')!.archivedAt = 'then';
    expect(await panes.sweepOnce(h.paseo.api)).toEqual([]);
    expect(opened).toEqual([]);
  });

  test('an ended team is left alone, and so is everything when the setting says no', async () => {
    h.store.update('guess', team => { team.endedAt = 'now'; });
    expect(await panes.sweepOnce(h.paseo.api)).toEqual([]);
    h.store.update('guess', team => { delete team.endedAt; });
    setting = false;
    expect(await panes.sweepOnce(h.paseo.api)).toEqual([]);
    setting = true;
    expect(await panes.sweepOnce(h.paseo.api)).toEqual([]);
  });

  test('when iTerm cannot be reached the sweep tries again after a minute, not at once', async () => {
    live = undefined;
    expect(await panes.sweepOnce(h.paseo.api)).toEqual([]);
    live = new Set();
    expect(await panes.sweepOnce(h.paseo.api)).toEqual([]);
    clock += 61_000;
    expect((await panes.sweepOnce(h.paseo.api)).sort()).toEqual(['guess/coder', 'guess/reviewer']);
  });
});

describe('the orchestrator', () => {
  const spawned = () => h.store.update('guess', team => { delete team.orchestrator; });
  const orchestrator = () => h.store.get('guess')!.members.find(m => m.label === 'orchestrator')!;

  test('the sweep restores the pane of a spawned orchestrator (no adoption record), opened with spawn', async () => {
    spawned();
    h.store.update('guess', team => { team.members.find(m => m.label === 'orchestrator')!.paneSessionId = 'pane-gone'; });
    live = new Set();
    expect(await panes.sweepOnce(h.paseo.api)).toEqual(['guess/orchestrator', 'guess/coder', 'guess/reviewer']);
    const opening = opened.find(o => o.title === 'orchestrator') as { spawn?: boolean } | undefined;
    expect(opening?.spawn).toBe(true);
    expect(opened.filter(o => (o as { spawn?: boolean }).spawn)).toHaveLength(1);
    expect(orchestrator().paneSessionId).toMatch(/^pane-/);
  });

  test('the sweep opens no pane for an adopted orchestrator, the user\'s own session, and still restores the workers', async () => {
    expect(await panes.sweepOnce(h.paseo.api)).toEqual(['guess/coder', 'guess/reviewer']);
    expect(opened.some(o => o.title === 'orchestrator')).toBe(false);
    expect(orchestrator().paneSessionId).toBeUndefined();
  });

  test('a spawned orchestrator whose pane is still there keeps it', async () => {
    spawned();
    h.store.update('guess', team => { team.members.find(m => m.label === 'orchestrator')!.paneSessionId = 'pane-live'; });
    live = new Set(['pane-live']);
    expect(await panes.ensure(h.paseo.api, h.team(), orchestrator())).toEqual({ paneId: 'pane-live', opened: false });
  });
});

describe('pane list', () => {
  test('the window manager reads the session ids, and says nothing when the CLI fails or prints something else', async () => {
    const run = async (args: string[]) => { expect(args).toEqual(['pane', 'list', '--json']); return JSON.stringify([{ sessionId: 'a', name: 'x' }, { sessionId: 'b' }, { nope: 1 }]); };
    expect(await new WindowManager({ run }).list()).toEqual(new Set(['a', 'b']));
    expect(await new WindowManager({ run: async () => { throw new Error('no iterm'); } }).list()).toBeUndefined();
    expect(await new WindowManager({ run: async () => 'not json' }).list()).toBeUndefined();
    expect(await new WindowManager({ run: async () => '{}' }).list()).toBeUndefined();
  });
});

describe('after a reload that healed a dead agent', () => {
  test('the pane is opened again and the message says so; a pane that is still there is not opened twice', async () => {
    const health = new Health({
      store: h.store, tasks: h.service, windows: windows as never, panes,
      launch: async () => { throw new Error('no launch'); },
      sleep: async () => {}, aliveWithinMs: 3000, pickupWithinMs: 3000,
    });
    const coder = () => h.paseo.agents.get('a-coder')!;
    h.store.update('guess', team => { team.members.find(m => m.label === 'coder')!.paneSessionId = 'pane-gone'; });
    coder().status = 'closed';
    coder().onReload = () => { coder().status = 'idle'; };
    const result = await health.revive(h.paseo.api, h.team(), 'coder');
    expect(result).toMatchObject({ agentId: 'a-coder', replaced: false });
    expect(result!.message).toContain('its pane was opened again (pane-1)');
    expect(recorded()).toBe('pane-1');
    expect(opened).toHaveLength(1);

    coder().status = 'closed';
    await health.revive(h.paseo.api, h.team(), 'coder');
    expect(opened).toHaveLength(1);
  });
});
