import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { alwaysOnOf, clearAttached, Inbox, isAttached, markAttached, RoutedNoticeBox, Teller, tellUserTool } from '../../server/inbox';
import type { Identity } from '../../server/team/identity';
import { fakeExec, makeTeam, NOW, tmp } from './helpers';

function world(charter: Record<string, unknown> | null = { alwaysOn: true, dailyBudget: 5 }) {
  const root = tmp('routing');
  const team = makeTeam('t1t1t1t1-0000-0000-0000-000000000000', {}, charter);
  const folder = join(root, team.id);
  mkdirSync(folder, { recursive: true });
  const inbox = new Inbox({ file: join(root, 'inbox.jsonl'), now: () => NOW });
  const notifications = fakeExec();
  const teller = new Teller({ inbox, now: () => NOW, notify: { exec: notifications.exec, platform: 'darwin', env: { PATH: '/nowhere' }, extraDirs: [] } });
  const notices = new RoutedNoticeBox(() => folder, { teller, team: id => (id === team.id ? team : undefined), folder: () => folder });
  return { root, team, folder, inbox, notifications, teller, notices };
}

const permission = '[permission] reviewer is waiting for your yes or no: bash `git push origin main`';
const settle = () => new Promise(resolve => setTimeout(resolve, 20));

describe('alwaysOnOf', () => {
  test('reads alwaysOn and dailyBudget from the charter; a team without them is a normal team with the default budget', () => {
    expect(alwaysOnOf(makeTeam('a', {}, { alwaysOn: true, dailyBudget: 2.5 }))).toEqual({ alwaysOn: true, dailyBudget: 2.5 });
    expect(alwaysOnOf(makeTeam('a', {}, { alwaysOn: true }))).toEqual({ alwaysOn: true, dailyBudget: 5 });
    expect(alwaysOnOf(makeTeam('a', {}, { alwaysOn: 'yes', dailyBudget: -1 }))).toEqual({ alwaysOn: false, dailyBudget: 5 });
    expect(alwaysOnOf(makeTeam('a', {}, null))).toEqual({ alwaysOn: false, dailyBudget: 5 });
    expect(alwaysOnOf(undefined)).toEqual({ alwaysOn: false, dailyBudget: 5 });
  });
});

describe('the attached marker', () => {
  test('a terminal is attached while the marker\'s process is alive', () => {
    const { folder } = world();
    expect(isAttached(folder)).toBe(false);
    markAttached(folder, 4242);
    expect(isAttached(folder, pid => pid === 4242)).toBe(true);
    expect(isAttached(folder, () => false)).toBe(false);
    clearAttached(folder);
    expect(existsSync(join(folder, 'attached.json'))).toBe(false);
    expect(isAttached(folder, () => true)).toBe(false);
    markAttached(folder);
    expect(isAttached(folder)).toBe(true);
  });
});

describe('RoutedNoticeBox (C3)', () => {
  test('an always-on team with no terminal attached: a notice for the user goes to the orchestrator and to the inbox, with a notification', async () => {
    const w = world();
    w.notices.add(w.team.id, permission);
    await settle();
    expect(w.notices.pending(w.team.id)).toEqual([permission]);
    const [entry] = w.inbox.list();
    expect(entry).toMatchObject({ team: w.team.id, name: w.team.name, kind: 'permission', title: 'A member is waiting for your yes or no', read: false });
    expect(entry!.summary).toContain('reviewer is waiting for your yes or no');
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
    markAttached(w.folder);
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
    const tool = tellUserTool(identity, w.teller);
    return tool.execute(input as never, { agent: { id: 'a', metadata: {} }, paseo: {} } as never) as Promise<{ text: string; isError?: boolean }>;
  };

  test('a PR event turned into a tell: one inbox entry and one notification, no terminal needed', async () => {
    const w = world();
    const result = await call(w, { title: 'PR 12: a check failed', summary: 'lint is red on 3f2a', url: 'https://github.com/o/r/pull/12', kind: 'pr' });
    expect(result.isError).toBeUndefined();
    expect(result.text).toMatch(/^Told the user/);
    expect(w.inbox.list()).toMatchObject([{ team: w.team.id, name: w.team.name, kind: 'pr', title: 'PR 12: a check failed', url: 'https://github.com/o/r/pull/12' }]);
    expect(w.notifications.calls).toHaveLength(1);
  });

  test('a member of the team may tell the user too', async () => {
    const w = world();
    await call(w, { title: 'Review done' }, { kind: 'member', team: w.team, label: 'reviewer' });
    expect(w.inbox.list()).toHaveLength(1);
  });

  test('NO_REPLY writes nothing', async () => {
    const w = world();
    expect((await call(w, { title: 'NO_REPLY' })).text).toBe('NO_REPLY: nothing written.');
    expect(w.inbox.list()).toEqual([]);
    expect(w.notifications.calls).toEqual([]);
  });

  test('an agent that is on no team cannot use it', async () => {
    const w = world();
    expect(await call(w, { title: 'x' }, null)).toMatchObject({ isError: true });
    expect(w.inbox.list()).toEqual([]);
  });
});
