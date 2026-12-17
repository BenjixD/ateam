import { describe, expect, test, vi } from 'vitest';
import { prActions, type CommandUi } from '../../src/prs/commands';
import { PrStore } from '../../src/prs/store';
import { answer, askedNumbers, ok, tracked } from './helpers';

function setup(opts: { listed?: number[]; github?: Record<number, object | null>; select?: string | undefined; exit?: { code: number; stderr: string } } = {}) {
  const list = (opts.listed ?? [1, 2]).map(n => tracked(n, `coder-${n}`));
  const github = opts.github ?? { 1: { checks: [ok], reviewDecision: 'APPROVED' }, 2: { checks: [ok] } };
  const runGh = vi.fn(async (args: string[]) => answer(Object.fromEntries(askedNumbers(args).map(n => [n, github[n] ?? null]))));
  const store = new PrStore({ tracked: () => list, runGh, pollMs: 1 });
  const runCommand = vi.fn(async () => opts.exit ?? { code: 0, stderr: '' });
  const toast = vi.fn();
  const select = vi.fn(async () => opts.select);
  const ui: CommandUi = { toast, select };
  const actions = prActions({
    store, ui, runCommand, itermMcp: 'node /x/index.js', enabled: () => true,
    members: () => [{ label: 'coder-1', paneSessionId: 'PANE-1' }, { label: 'coder-2' }],
  });
  return { store, runGh, runCommand, toast, select, actions, command: (id: string) => actions.commands.find(c => c.id === id)! };
}

describe('Open PR', () => {
  test('one open PR opens straight away; several ask which, listing the ready one first', async () => {
    const one = setup({ listed: [1], github: { 1: { checks: [ok] } } });
    await one.store.refresh();
    await one.command('agent-teams.open-pr').run();
    expect(one.runCommand).toHaveBeenCalledWith('open', ['https://github.com/o/r/pull/1']);

    const two = setup({ select: 'https://github.com/o/r/pull/2' });
    await two.store.refresh();
    await two.command('agent-teams.open-pr').run();
    const options = (two.select.mock.calls[0] as unknown[])[1] as { value: string; footer?: string }[];
    expect(options.map(o => o.value)).toEqual(['https://github.com/o/r/pull/1', 'https://github.com/o/r/pull/2']);
    expect(options[0].footer).toBe('ready to merge');
    expect(two.runCommand).toHaveBeenCalledWith('open', ['https://github.com/o/r/pull/2']);
  });

  test('cancelling the choice opens nothing; no open PR says so', async () => {
    const s = setup({ select: undefined });
    await s.store.refresh();
    await s.command('agent-teams.open-pr').run();
    expect(s.runCommand).not.toHaveBeenCalled();
    const none = setup({ github: { 1: { state: 'MERGED' }, 2: { state: 'CLOSED' } } });
    await none.store.refresh();
    await none.command('agent-teams.open-pr').run();
    expect(none.toast).toHaveBeenCalledWith('No open PRs tracked by this team', 'info');
  });

  test('a row click opens that PR; a failing opener is a toast', async () => {
    const s = setup({ exit: { code: 1, stderr: 'no display' } });
    await s.actions.open('https://github.com/o/r/pull/1');
    expect(s.toast).toHaveBeenCalledWith('Open PR #1: no display', 'error');
  });
});

describe('Focus pane', () => {
  test('runs iterm-mcp pane focus with the member\'s pane; success is quiet', async () => {
    const s = setup();
    await s.actions.focus('coder-1');
    expect(s.runCommand).toHaveBeenCalledWith('node', ['/x/index.js', 'pane', 'focus', 'PANE-1', '--json']);
    expect(s.toast).not.toHaveBeenCalled();
  });

  test('exit 1 for a pane that is gone is a toast; a member without a pane too', async () => {
    const gone = setup({ exit: { code: 1, stderr: 'iterm-mcp: iTerm session not found: PANE-1' } });
    await gone.actions.focus('coder-1');
    expect(gone.toast).toHaveBeenCalledWith('Focus coder-1: its pane is closed', 'error');
    await gone.actions.focus('coder-2');
    expect(gone.toast).toHaveBeenLastCalledWith('Focus pane: coder-2 has no pane', 'error');
  });
});

describe('Refresh PRs now', () => {
  test('fetches now, whatever the poll interval; a gh failure is a toast', async () => {
    const s = setup();
    await s.command('agent-teams.refresh-prs').run();
    await s.command('agent-teams.refresh-prs').run();
    expect(s.runGh).toHaveBeenCalledTimes(2);
    expect(s.toast).not.toHaveBeenCalled();
    s.runGh.mockRejectedValueOnce(new Error('gh: HTTP 502'));
    await s.command('agent-teams.refresh-prs').run();
    expect(s.toast).toHaveBeenCalledWith('Could not refresh PRs: gh: HTTP 502', 'error');
  });
});

describe('only this team\'s PRs', () => {
  test('an open PR nobody tracks is neither asked for nor offered', async () => {
    const s = setup({ listed: [1], github: { 1: { checks: [ok] }, 77: { checks: [ok] } } });
    await s.store.refresh();
    expect(askedNumbers(s.runGh.mock.calls[0][0] as string[])).toEqual([1]);
    await s.command('agent-teams.open-pr').run();
    expect(s.select).not.toHaveBeenCalled();
    expect(s.runCommand).toHaveBeenCalledWith('open', ['https://github.com/o/r/pull/1']);
  });
});
