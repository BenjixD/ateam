import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { clearTerminalAttached, Inbox, isTerminalAttached, markTerminalAttached, RoutedNoticeBox, Teller, tellUserTool } from '../../server/inbox';
import { NOTHING_DELIVERED, STATE_IT, tellDescription } from '../../server/inbox/tellTool';
import type { Identity } from '../../server/team/identity';
import { tidyWakeText } from '../../server/aoo/tidyCheck';
import { isTeamNotice } from '../../server/tasks/NoticeBox';
import { fakeExec, makeTeam, NOW, tmp } from './helpers';

function world(alwaysOn: Record<string, unknown> | null = {}) {
  const root = tmp('routing');
  const team = makeTeam('t1t1t1t1-0000-0000-0000-000000000000', {}, alwaysOn);
  const folder = join(root, team.id);
  mkdirSync(folder, { recursive: true });
  const inbox = new Inbox({ file: join(root, 'inbox.jsonl'), now: () => NOW });
  const notifications = fakeExec();
  const teller = new Teller({ inbox, now: () => NOW, notify: { exec: notifications.exec, platform: 'darwin', env: { PATH: '/nowhere' }, extraDirs: [] } });
  const notices = new RoutedNoticeBox(() => folder, { teller, team: id => (id === team.id ? team : undefined), folder: () => folder });
  return { root, team, folder, inbox, notifications, teller, notices };
}

const permission = '[permission] reviewer is waiting for your yes or no: bash `git push origin main`';
const NOTHING_WRITTEN = `Nothing written: there was nothing new. ${NOTHING_DELIVERED}`;
const settle = () => new Promise(resolve => setTimeout(resolve, 20));

describe('the attached marker', () => {
  test('a terminal is attached while the marker\'s process is alive', () => {
    const { folder } = world();
    expect(isTerminalAttached(folder)).toBe(false);
    markTerminalAttached(folder, 4242);
    expect(isTerminalAttached(folder, pid => pid === 4242)).toBe(true);
    expect(isTerminalAttached(folder, () => false)).toBe(false);
    clearTerminalAttached(folder);
    expect(existsSync(join(folder, 'attached.json'))).toBe(false);
    expect(isTerminalAttached(folder, () => true)).toBe(false);
    markTerminalAttached(folder);
    expect(isTerminalAttached(folder)).toBe(true);
  });
});

describe('RoutedNoticeBox (C3)', () => {
  test('the weekly tidy check is a team notice for the orchestrator only: nothing in the inbox, no notification, while another [team notice still goes to the user', async () => {
    const w = world();
    w.notices.add(w.team.id, tidyWakeText(['reports/ holds 101 files']));
    await settle();
    expect(w.notices.pending(w.team.id)).toEqual([expect.stringMatching(/^\[team tidy\] Weekly tidy check/)]);
    expect(isTeamNotice(w.notices.pending(w.team.id)[0]!)).toBe(true);
    expect(w.inbox.list()).toEqual([]);
    expect(w.notifications.calls).toHaveLength(0);
    w.notices.add(w.team.id, '[team] coder did not retire cleanly');
    await settle();
    expect(w.inbox.list()).toHaveLength(1);
  });

  test('an always-on team with no terminal attached: a notice for the user goes to the orchestrator and to the inbox, with a notification', async () => {
    const w = world();
    w.notices.add(w.team.id, permission);
    await settle();
    expect(w.notices.pending(w.team.id)).toEqual([permission]);
    const [entry] = w.inbox.list();
    expect(entry).toMatchObject({ team: w.team.id, kind: 'permission', title: 'A member is waiting for your yes or no' });
    expect(entry!.text).toContain('reviewer is waiting for your yes or no');
    expect(entry).not.toHaveProperty('read');
    expect(w.notifications.calls).toHaveLength(1);
  });

  test('the same notice twice is one entry', async () => {
    const w = world();
    w.notices.add(w.team.id, permission);
    w.notices.add(w.team.id, permission);
    await settle();
    expect(w.inbox.list()).toHaveLength(1);
  });

  test('with a terminal attached, nothing goes to the inbox and nothing is shown', async () => {
    const w = world();
    markTerminalAttached(w.folder);
    w.notices.add(w.team.id, permission);
    await settle();
    expect(w.inbox.list()).toEqual([]);
    expect(w.notifications.calls).toEqual([]);
    expect(w.notices.pending(w.team.id)).toEqual([permission]);
  });

  test('a normal team, and a notice that is for the orchestrator only, are not routed', async () => {
    const normal = world(null);
    normal.notices.add(normal.team.id, permission);
    const always = world();
    always.notices.add(always.team.id, '[task T-3 completed by coder-1] done');
    always.notices.add('another-team', permission);
    await settle();
    expect(normal.inbox.list()).toEqual([]);
    expect(always.inbox.list()).toEqual([]);
    expect(normal.notices.pending(normal.team.id)).toEqual([permission]);
  });

  test('a team notice that is not a permission goes too', async () => {
    const w = world();
    w.notices.add(w.team.id, '[team] coder-2 did not retire cleanly: its worktree has unpushed commits');
    await settle();
    expect(w.inbox.list()).toMatchObject([{ kind: 'team', title: 'A member needs a look' }]);
  });
});

describe('tell_user', () => {
  const call = async (w: ReturnType<typeof world>, input: Record<string, unknown>, principal: unknown = { kind: 'orchestrator', team: w.team, label: 'orchestrator' }) => {
    const identity = { resolve: async () => principal } as unknown as Identity;
    const tool = tellUserTool(identity, w.teller, { folder: () => w.folder });
    return tool.execute(input as never, { agent: { id: 'a', metadata: {} }, paseo: {} } as never) as Promise<{ text: string; isError?: boolean }>;
  };

  test('a PR event turned into a tell: one inbox entry and one notification, no terminal needed', async () => {
    const w = world();
    const result = await call(w, { title: 'PR 12: a check failed', text: 'lint is red on 3f2a', url: 'https://github.com/o/r/pull/12', kind: 'pr' });
    expect(result.isError).toBeUndefined();
    expect(result.text).toMatch(/^Told the user/);
    expect(w.inbox.list()).toMatchObject([{ team: w.team.id, kind: 'pr', title: 'PR 12: a check failed', url: 'https://github.com/o/r/pull/12' }]);
    expect(w.notifications.calls).toHaveLength(1);
  });

  test('with a terminal attached to the orchestrator its call is the delivery: nothing written; once detached it writes again; a member\'s call always writes', async () => {
    const w = world();
    markTerminalAttached(w.folder);
    expect((await call(w, { title: 'PR 12: a check failed' })).text).toMatch(/^Shown to the user in the attached terminal/);
    expect(w.inbox.list()).toEqual([]);
    expect(w.notifications.calls).toEqual([]);

    await call(w, { title: 'Member finding' }, { kind: 'member', team: w.team, label: 'reviewer' });
    expect(w.inbox.list().map(e => e.title)).toEqual(['Member finding']);

    clearTerminalAttached(w.folder);
    expect((await call(w, { title: 'PR 12: a check failed' })).text).toMatch(/^Told the user/);
    expect(w.inbox.list().map(e => e.title)).toEqual(['Member finding', 'PR 12: a check failed']);
    expect(w.notifications.calls).toHaveLength(2);
  });

  test('a blank call with a terminal attached is no notice: an always-on orchestrator is told nothing was delivered, a normal team is as before (G7 C10, #91 round 4)', async () => {
    const w = world();
    markTerminalAttached(w.folder);
    for (const input of [{ title: '  ', text: '' }, { title: '' }, { title: ' ', text: '\n' }]) {
      const text = (await call(w, input)).text;
      expect(text).not.toMatch(/Shown to the user|Told the user/);
      expect(text).toMatch(/Nothing to tell/);
      expect(text).toContain(NOTHING_DELIVERED);
    }
    expect(w.inbox.list()).toEqual([]);
    expect((await call(w, { title: 'PR 12: a check failed' })).text).toMatch(/^Shown to the user in the attached terminal/);
    const normal = world(null);
    markTerminalAttached(normal.folder);
    expect((await call(normal, { title: '  ' })).text).toMatch(/^Shown to the user in the attached terminal/);
  });

  test('a marker whose process is gone does not count as a terminal', async () => {
    const w = world();
    markTerminalAttached(w.folder, 2_147_483_000);
    expect((await call(w, { title: 'x' })).text).toMatch(/^Told the user/);
  });

  test('a member of the team may tell the user too', async () => {
    const w = world();
    await call(w, { title: 'Review done' }, { kind: 'member', team: w.team, label: 'reviewer' });
    expect(w.inbox.list()).toHaveLength(1);
  });

  test('an always-on orchestrator\'s call that told the user says in its result to end the turn with a line stating it; the shared description stays neutral', async () => {
    const w = world();
    expect((await call(w, { title: 'PR 12: a check failed' })).text).toMatch(/^Told the user .*\). Now end your turn with one line stating this notice; a turn that told the user something never ends silently\.$/);
    markTerminalAttached(w.folder);
    expect((await call(w, { title: 'PR 13: a check failed' })).text).toMatch(/^Shown to the user in the attached terminal.*written\. Now end your turn with one line stating this notice/);
    clearTerminalAttached(w.folder);
    expect(tellDescription).not.toMatch(/end your turn with one line|never answer NO_REPLY/);
    expect((await call(w, { title: 'NO_REPLY' })).text).toBe(NOTHING_WRITTEN);
  });

  test('a normal team (no always-on) and the members of an always-on team keep the old receipts: no end-turn instruction', async () => {
    const normal = world(null);
    const told = await call(normal, { title: 'PR 12: a check failed' });
    expect(told.text).toMatch(/^Told the user \(inbox entry written, notification shown\)\.$/);
    markTerminalAttached(normal.folder);
    expect((await call(normal, { title: 'PR 13' })).text).toBe('Shown to the user in the attached terminal: no inbox entry or notification written.');
    const aoo = world();
    const member = await call(aoo, { title: 'Review done' }, { kind: 'member', team: aoo.team, label: 'reviewer' });
    expect(member.text).not.toMatch(/end your turn|STATE|NO_REPLY/);
    for (const text of [told.text, member.text]) expect(text).not.toContain(STATE_IT);
  });

  test('nothing the tool says tells an agent to write NO_REPLY: the user reads the session, so a quiet turn ends with no text', async () => {
    const w = world();
    expect(tellDescription).not.toMatch(/end the turn with NO_REPLY|end the turn with exactly NO_REPLY/);
    expect(STATE_IT).not.toContain('NO_REPLY');
    for (const text of [(await call(w, { title: 'NO_REPLY' })).text, (await call(w, { title: 'PR 12: a check failed' })).text]) expect(text).not.toMatch(/NO_REPLY/);
  });

  test('a call that delivered nothing says so to an always-on orchestrator (so the turn can end with no text); every other caller keeps the old receipts (#91 review)', async () => {
    const aoo = world();
    await call(aoo, { title: 'PR 12: a check failed' });
    const again = await call(aoo, { title: 'PR 12: a check failed' });
    expect(again.text).toBe(`The same entry is still unread in the inbox: not written again. ${NOTHING_DELIVERED}`);
    expect((await call(aoo, { title: '', text: '' })).text).toBe(`Nothing to tell: the title and text are empty. ${NOTHING_DELIVERED}`);
    const normal = world(null);
    expect((await call(normal, { title: 'NO_REPLY' })).text).toBe('NO_REPLY: nothing written.');
    await call(normal, { title: 'PR 12' });
    expect((await call(normal, { title: 'PR 12' })).text).toBe('The same entry is still unread in the inbox: not written again.');
    expect((await call(normal, { title: '', text: '' })).text).toBe('Nothing to tell: the title and text are empty.');
    const member = { kind: 'member', team: aoo.team, label: 'reviewer' } as const;
    expect((await call(aoo, { title: 'NO_REPLY' }, member)).text).toBe('NO_REPLY: nothing written.');
  });

  test('NO_REPLY writes nothing', async () => {
    const w = world();
    expect((await call(w, { title: 'NO_REPLY' })).text).toBe(NOTHING_WRITTEN);
    expect(w.inbox.list()).toEqual([]);
    expect(w.notifications.calls).toEqual([]);
  });

  test('an agent that is on no team cannot use it', async () => {
    const w = world();
    expect(await call(w, { title: 'x' }, null)).toMatchObject({ isError: true });
    expect(w.inbox.list()).toEqual([]);
  });
});
