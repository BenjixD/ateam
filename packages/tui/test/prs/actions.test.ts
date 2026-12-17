import { describe, expect, test, vi } from 'vitest';
import { focusMemberPane, focusPaneCommand, openPr, openUrlCommand } from '../../src/prs/actions';
import { DEFAULT_POLL_MINUTES, resolvePrOptions } from '../../src/prs/options';

describe('open a PR', () => {
  test('opens a web address with the system opener, no shell', () => {
    expect(openUrlCommand('https://github.com/o/r/pull/1', 'darwin')).toEqual({ command: 'open', args: ['https://github.com/o/r/pull/1'] });
    expect(openUrlCommand('https://github.com/o/r/pull/1', 'linux').command).toBe('xdg-open');
  });

  test('refuses anything that is not http(s), and reports instead of throwing', async () => {
    expect(() => openUrlCommand('file:///etc/passwd')).toThrow('not a web address');
    const run = vi.fn();
    expect(await openPr({ url: 'javascript:alert(1)', number: 1 }, run)).toMatchObject({ ok: false });
    expect(run).not.toHaveBeenCalled();
  });

  test('reports success, and the failure of the opener', async () => {
    const pr = { url: 'https://github.com/o/r/pull/1', number: 1 };
    expect(await openPr(pr, async () => ({ code: 0, stderr: '' }))).toEqual({ ok: true, message: 'Opened PR #1' });
    expect(await openPr(pr, async () => ({ code: 1, stderr: 'no display\nmore' }))).toEqual({ ok: false, message: 'Open PR #1: no display' });
    expect((await openPr(pr, async () => { throw new Error('ENOENT'); })).message).toBe('Open PR #1: ENOENT');
  });
});

describe('focus a pane', () => {
  test('runs `iterm-mcp pane focus <id>`; the command may carry arguments', () => {
    expect(focusPaneCommand('iterm-mcp', 'ABC-123')).toEqual({ command: 'iterm-mcp', args: ['pane', 'focus', 'ABC-123'] });
    expect(focusPaneCommand('node /x/build/index.js', 'ABC')).toEqual({ command: 'node', args: ['/x/build/index.js', 'pane', 'focus', 'ABC'] });
  });

  test('refuses an id that is not a plain session id', () => {
    expect(() => focusPaneCommand('iterm-mcp', 'x"; rm')).toThrow('not an iTerm session id');
  });

  const members = [{ label: 'coder-1', paneSessionId: 'PANE-1' }, { label: 'coder-2' }];

  test('focuses the pane of the PR\'s member, with the exit status as the result', async () => {
    const run = vi.fn(async () => ({ code: 0, stderr: '' }));
    expect(await focusMemberPane('coder-1', members, 'iterm-mcp', run)).toEqual({ ok: true, message: 'Focused coder-1' });
    expect(run).toHaveBeenCalledWith('iterm-mcp', ['pane', 'focus', 'PANE-1']);
    expect(await focusMemberPane('coder-1', members, 'iterm-mcp', async () => ({ code: 1, stderr: 'iterm-mcp: iTerm session not found: PANE-1' })))
      .toEqual({ ok: false, message: 'Focus coder-1: iterm-mcp: iTerm session not found: PANE-1' });
  });

  test('a member without a pane, or not in the snapshot, is a message, and nothing runs', async () => {
    const run = vi.fn();
    expect(await focusMemberPane('coder-2', members, 'iterm-mcp', run)).toEqual({ ok: false, message: 'Focus pane: coder-2 has no pane' });
    expect((await focusMemberPane('ghost', members, 'iterm-mcp', run)).ok).toBe(false);
    expect(run).not.toHaveBeenCalled();
  });
});

describe('resolvePrOptions', () => {
  test('polls every 30 minutes unless prPollMinutes says otherwise, never faster than 5', () => {
    expect(resolvePrOptions(undefined).pollMs).toBe(DEFAULT_POLL_MINUTES * 60_000);
    expect(resolvePrOptions({ prPollMinutes: 10 }).pollMs).toBe(600_000);
    expect(resolvePrOptions({ prPollMinutes: 0.1 }).pollMs).toBe(300_000);
    expect(resolvePrOptions({ prPollMinutes: 'x' }).pollMs).toBe(1_800_000);
    expect(resolvePrOptions({ prPollMinutes: NaN }).pollMs).toBe(1_800_000);
  });

  test('iterm-mcp command defaults to iterm-mcp', () => {
    expect(resolvePrOptions({}).itermMcp).toBe('iterm-mcp');
    expect(resolvePrOptions({ itermMcp: ' node /x/index.js ' }).itermMcp).toBe('node /x/index.js');
  });
});
