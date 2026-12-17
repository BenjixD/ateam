import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { Inbox, isNoReply, Teller } from '../../server/inbox';
import { fakeExec, NOW, tmp } from './helpers';

const make = () => {
  const root = tmp('tell');
  let clock = NOW;
  const inbox = new Inbox({ file: join(root, 'inbox.jsonl'), now: () => clock });
  const { exec, calls } = fakeExec();
  const teller = new Teller({ inbox, now: () => clock, notify: { exec, platform: 'darwin', env: { PATH: '/nowhere' }, extraDirs: [] } });
  return { inbox, teller, calls, tick: (ms: number) => { clock += ms; } };
};

describe('isNoReply', () => {
  test.each(['NO_REPLY', ' no_reply ', '`NO_REPLY`', '"NO_REPLY".', 'NO REPLY', '**NO_REPLY**'])('%s is', text => expect(isNoReply(text)).toBe(true));
  test.each(['', undefined, 'NO_REPLY, but PR 12 failed', 'no reply needed for PR 12', 'REPLY'])('%s is not', text => expect(isNoReply(text)).toBe(false));
});

describe('Teller', () => {
  test('writes one entry and shows one notification', async () => {
    const { teller, inbox, calls } = make();
    const result = await teller.tell({ team: 't1', name: 'PR watch', kind: 'pr', title: 'PR 12 has a failing check', summary: 'lint', url: 'https://github.com/o/r/pull/12' });
    expect(result).toMatchObject({ written: true, notified: 'osascript' });
    expect(inbox.list()).toHaveLength(1);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toContain('PR watch: PR 12 has a failing check');
  });

  test('NO_REPLY writes nothing and shows nothing', async () => {
    const { teller, inbox, calls } = make();
    expect(await teller.tell({ team: 't1', kind: 'pr', title: 'NO_REPLY' })).toEqual({ written: false, skipped: 'no-reply' });
    expect(await teller.tell({ team: 't1', kind: 'pr', title: 'Checked', summary: ' NO_REPLY ' })).toEqual({ written: false, skipped: 'no-reply' });
    expect(await teller.tell({ team: 't1', kind: 'pr', title: ' ', summary: '' })).toEqual({ written: false, skipped: 'empty' });
    expect(inbox.list()).toEqual([]);
    expect(calls).toEqual([]);
  });

  test('the same entry, still unread, is written once; after it is read or ten minutes later it is written again', async () => {
    const { teller, inbox, calls, tick } = make();
    const entry = { team: 't1', kind: 'pr', title: 'PR 12 merged', summary: 'done' };
    expect((await teller.tell(entry)).written).toBe(true);
    tick(60_000);
    expect(await teller.tell(entry)).toMatchObject({ written: false, skipped: 'duplicate' });
    expect(await teller.tell({ ...entry, team: 't2' })).toMatchObject({ written: true });
    await inbox.markRead({ team: 't1' });
    expect((await teller.tell(entry)).written).toBe(true);
    tick(11 * 60_000);
    expect((await teller.tell({ ...entry, team: 't2' })).written).toBe(true);
    expect(inbox.list()).toHaveLength(4);
    expect(calls).toHaveLength(4);
  });

  test('a failed notification still leaves the entry in the inbox', async () => {
    const root = tmp('tell-fail');
    const inbox = new Inbox({ file: join(root, 'inbox.jsonl') });
    const teller = new Teller({ inbox, notify: { exec: async () => { throw new Error('no osascript'); }, platform: 'darwin', env: { PATH: '/nowhere' }, extraDirs: [] } });
    const result = await teller.tell({ team: 't1', kind: 'pr', title: 'PR 12' });
    expect(result).toMatchObject({ written: true, notified: 'failed' });
    expect(inbox.list()).toHaveLength(1);
  });
});
