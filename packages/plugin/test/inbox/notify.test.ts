import { describe, expect, test } from 'vitest';
import { notify } from '../../server/inbox';
import { fail, fakeExec } from './helpers';

const base = { platform: 'darwin' as const, env: { PATH: '/nowhere' }, extraDirs: [] as string[] };

describe('notify', () => {
  test('uses osascript with the text as arguments, never inside the script', async () => {
    const { exec, calls } = fakeExec();
    const text = `done" & (do shell script "touch /tmp/pwned") & "`;
    expect(await notify({ title: 'PR watch', message: text }, { ...base, exec })).toBe('osascript');
    expect(calls).toHaveLength(1);
    expect(calls[0]).toContain('on run argv');
    expect(calls[0]!.split(' -- ')[0]).not.toContain('pwned');
    expect(calls[0]!.endsWith(` -- ${text} PR watch`)).toBe(true);
  });

  test('prefers terminal-notifier when it is installed, with a link to open', async () => {
    const { exec, calls } = fakeExec();
    const result = await notify({ title: 'PR 12', message: '-x failed', url: 'https://github.com/o/r/pull/12' }, { ...base, exec, extraDirs: ['/opt/x'], exists: p => p === '/opt/x/terminal-notifier' });
    expect(result).toBe('terminal-notifier');
    expect(calls).toEqual(['/opt/x/terminal-notifier -title PR 12 -message \u2013x failed -group agent-teams -open https://github.com/o/r/pull/12']);
  });

  test('falls back to osascript when terminal-notifier fails', async () => {
    const { exec, calls } = fakeExec(file => (file.endsWith('terminal-notifier') ? fail(1) : undefined));
    expect(await notify({ title: 'a', message: 'b' }, { ...base, exec, extraDirs: ['/opt/x'], exists: () => true })).toBe('osascript');
    expect(calls).toHaveLength(2);
  });

  test('reports a failure, a platform without notifications and the off switch, and never throws', async () => {
    expect(await notify({ title: 'a', message: 'b' }, { ...base, exec: fakeExec(() => fail(1)).exec })).toBe('failed');
    expect(await notify({ title: 'a', message: 'b' }, { ...base, exec: async () => { throw new Error('boom'); } })).toBe('failed');
    const none = fakeExec();
    expect(await notify({ title: 'a', message: 'b' }, { ...base, exec: none.exec, platform: 'linux' })).toBe('unsupported');
    expect(await notify({ title: 'a', message: 'b' }, { ...base, exec: none.exec, env: { AGENT_TEAMS_NO_NOTIFY: '1' } })).toBe('off');
    expect(none.calls).toEqual([]);
  });
});
