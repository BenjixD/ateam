import { describe, expect, test } from 'vitest';
import { WindowManager, type CliRunner } from '../../server/team/windows';
import { fakePaseo } from '../helpers/fakes';

const setup = (run: CliRunner, attempts = 5) => {
  const sleeps: number[] = [];
  const windows = new WindowManager({ run, poll: { attempts, intervalMs: 500 }, sleep: async ms => { sleeps.push(ms); } });
  return { windows, sleeps };
};
const request = { agentId: 'a1', group: 'big-change', title: 'coder-1', cwd: '/repo' };

describe('WindowManager.open', () => {
  test('opens `opencode --session <id>` in the team group and returns the printed pane id', async () => {
    const calls: string[][] = [];
    const { windows } = setup(async args => { calls.push(args); return 'PANE-1\n'; });
    const paseo = fakePaseo();
    paseo.addAgent('a1', { sessionId: 'ses_abc' });
    expect(await windows.open(paseo.api, request)).toBe('PANE-1');
    expect(calls).toEqual([['pane', 'open', '--group', 'big-change', '--title', 'coder-1', '--cwd', '/repo', '--', 'opencode', '--session', 'ses_abc']]);
  });

  test.each(['orchestrator', 'Orchestrator', ' ORCHESTRATOR '])('no pane is opened for the orchestrator (title %j) unless the team is spawned: the CLI is not even called', async title => {
    const calls: string[][] = [];
    const { windows, sleeps } = setup(async args => { calls.push(args); return 'PANE-1'; });
    const paseo = fakePaseo();
    paseo.addAgent('a1', { sessionId: 'ses_abc' });
    expect(await windows.open(paseo.api, { ...request, title })).toBeUndefined();
    expect(await windows.open(paseo.api, { ...request, title, spawn: false })).toBeUndefined();
    expect(calls).toEqual([]);
    expect(sleeps).toEqual([]);
  });

  test('a spawned team\'s orchestrator gets its pane, and the CLI is told with --spawn; a member never gets the flag', async () => {
    const calls: string[][] = [];
    const { windows } = setup(async args => { calls.push(args); return 'PANE-1'; });
    const paseo = fakePaseo();
    paseo.addAgent('a1', { sessionId: 'ses_abc' });
    expect(await windows.open(paseo.api, { ...request, title: 'orchestrator', spawn: true })).toBe('PANE-1');
    expect(await windows.open(paseo.api, { ...request, spawn: true })).toBe('PANE-1');
    expect(calls).toEqual([
      ['pane', 'open', '--group', 'big-change', '--title', 'orchestrator', '--cwd', '/repo', '--spawn', '--', 'opencode', '--session', 'ses_abc'],
      ['pane', 'open', '--group', 'big-change', '--title', 'coder-1', '--cwd', '/repo', '--', 'opencode', '--session', 'ses_abc'],
    ]);
  });

  test('polls until the session id appears', async () => {
    const { windows, sleeps } = setup(async () => 'P');
    const paseo = fakePaseo();
    paseo.addAgent('a1', { sessionId: 'ses_late', sessionAfter: 3 });
    expect(await windows.open(paseo.api, request)).toBe('P');
    expect(sleeps).toEqual([500, 500, 500]);
  });

  test('gives up without a pane when the session id never appears', async () => {
    const calls: string[][] = [];
    const { windows } = setup(async args => { calls.push(args); return 'P'; }, 3);
    const paseo = fakePaseo();
    paseo.addAgent('a1', { sessionId: null });
    expect(await windows.open(paseo.api, request)).toBeUndefined();
    expect(calls).toEqual([]);
  });

  test('takes the last line of stdout as the id and rejects an empty one', async () => {
    const paseo = fakePaseo();
    paseo.addAgent('a1');
    expect(await setup(async () => 'warning\nP9\n').windows.open(paseo.api, request)).toBe('P9');
    await expect(setup(async () => '\n').windows.open(paseo.api, request)).rejects.toThrow(/no pane id/);
  });

  test('a CLI failure rejects', async () => {
    const paseo = fakePaseo();
    paseo.addAgent('a1');
    await expect(setup(async () => { throw new Error('exit 1'); }).windows.open(paseo.api, request)).rejects.toThrow('exit 1');
  });

  test('closes the pane at once when the agent was closed while it was opening', async () => {
    const calls: string[][] = [];
    let windows!: WindowManager;
    const run: CliRunner = async args => {
      calls.push(args);
      if (args[1] === 'open') await windows.close('a1', undefined); // the agent is archived while the CLI works
      return 'P1';
    };
    windows = setup(run).windows;
    const paseo = fakePaseo();
    paseo.addAgent('a1');
    expect(await windows.open(paseo.api, request)).toBeUndefined();
    expect(calls.map(c => c.slice(0, 3))).toEqual([['pane', 'open', '--group'], ['pane', 'close', 'P1']]);
  });
});

describe('WindowManager.close', () => {
  test('runs `pane close <id>`', async () => {
    const calls: string[][] = [];
    await setup(async args => { calls.push(args); return ''; }).windows.close('a1', 'P1');
    expect(calls).toEqual([['pane', 'close', 'P1']]);
  });

  test('does nothing without a pane id', async () => {
    const calls: string[][] = [];
    await setup(async args => { calls.push(args); return ''; }).windows.close('a1', undefined);
    expect(calls).toEqual([]);
  });
});
