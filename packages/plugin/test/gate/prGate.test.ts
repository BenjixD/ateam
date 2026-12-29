import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import type { Exec } from '../../server/autostart/exec';
import { diff, runGates, type PrSnapshot } from '../../server/gate/prGate';
import { Inbox, Teller } from '../../server/inbox';
import { pauseAlwaysOn } from '../../server/team/alwaysOn';
import { fakeExec, makeTeam, NOW, ok, teamStore, tmp } from '../inbox/helpers';

const URL = 'https://github.com/o/r/pull/7';
type Fake = { state?: string; head?: string; comments?: string[]; inline?: string[]; reviews?: { author: { login: string }; state: string }[]; checks?: { name: string; conclusion: string; status: string }[]; reviewRequested?: boolean };

function world(initial: Fake = {}) {
  const root = tmp('gate');
  const team = makeTeam('3110dd4c-0000-0000-0000-000000000000');
  const store = teamStore(root, [team]);
  const folder = store.folder(team.id);
  const pr: Fake = { state: 'OPEN', head: 'aaaaaaa1', comments: [], inline: [], reviews: [], checks: [], reviewRequested: true, ...initial };
  const calls: string[][] = [];
  const { exec } = fakeExec((_file, args) => {
    calls.push(args);
    const line = args.join(' ');
    if (line.startsWith('api user')) return ok('me\n');
    if (line.startsWith('search prs')) {
      return ok(JSON.stringify(pr.reviewRequested && args.includes('--review-requested') ? [{ url: URL, title: 'fix it', isDraft: false, author: { login: 'them' }, repository: { nameWithOwner: 'o/r' } }] : []));
    }
    if (line.startsWith('pr view')) {
      return ok(JSON.stringify({ number: 7, title: 'fix it', url: URL, state: pr.state, headRefOid: pr.head, author: { login: 'them' }, latestReviews: pr.reviews, comments: pr.comments!.map(login => ({ author: { login } })), statusCheckRollup: pr.checks }));
    }
    if (line.startsWith('api repos/o/r/pulls/7/comments')) return ok(JSON.stringify(pr.inline));
    return { code: 2, stdout: '', stderr: 'unknown', timedOut: false };
  });
  const inbox = new Inbox({ file: join(root, 'inbox.jsonl'), now: () => NOW });
  const notifications = fakeExec();
  const teller = new Teller({ inbox, now: () => NOW, notify: { exec: notifications.exec, platform: 'darwin', env: { PATH: '/nowhere' }, extraDirs: [] } });
  const wakes: Array<{ teamId: string; text: string }> = [];
  const wakeFails = { on: false };
  const run = () => runGates({ store, teller, exec: exec as Exec, gh: 'gh', now: () => NOW, wake: async (teamId, text) => { if (wakeFails.on) throw new Error('daemon down'); wakes.push({ teamId, text }); } });
  const optIn = (config: object = {}) => writeFileSync(join(folder, 'gate.json'), JSON.stringify(config));
  return { team, store, folder, pr, calls, inbox, notifications, run, optIn, wakes, wakeFails };
}

describe('PR gate', () => {
  test('a team without gate.json is not looked at', async () => {
    const w = world();
    expect(await w.run()).toEqual({});
    expect(w.calls).toEqual([]);
  });

  test('the first run records what exists and tells nothing; a quiet run after it writes nothing', async () => {
    const w = world();
    w.optIn();
    expect((await w.run())[w.team.id]).toMatchObject({ action: 'baseline', tracked: 1, told: 0 });
    expect(w.inbox.list({})).toEqual([]);
    expect((await w.run())[w.team.id]).toMatchObject({ action: 'ok', told: 0 });
    expect(w.inbox.list({})).toEqual([]);
    expect(w.notifications.calls).toEqual([]);
  });

  test('a new comment and new commits give one inbox entry and one notification, then nothing again', async () => {
    const w = world();
    w.optIn();
    await w.run();
    w.pr.comments = ['alice'];
    w.pr.head = 'bbbbbbb2';
    const result = (await w.run())[w.team.id]!;
    expect(result).toMatchObject({ action: 'told', told: 1 });
    const entries = w.inbox.list({});
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ team: w.team.id, kind: 'pr', url: URL });
    expect(entries[0]!.title).toContain('r#7');
    expect(entries[0]!.text).toContain('New commits pushed');
    expect(entries[0]!.text).toContain('1 new comment');
    expect(w.notifications.calls).toHaveLength(1);
    expect((await w.run())[w.team.id]).toMatchObject({ action: 'ok', told: 0 });
    expect(w.inbox.list({})).toHaveLength(1);
  });

  test('a new PR after the baseline, a failing check and a merge are each told', async () => {
    const w = world({ reviewRequested: false });
    w.optIn();
    await w.run();
    w.pr.reviewRequested = true;
    expect((await w.run())[w.team.id]).toMatchObject({ told: 1 });
    w.pr.checks = [{ name: 'lint', conclusion: 'FAILURE', status: 'COMPLETED' }];
    await w.run();
    w.pr.state = 'MERGED';
    await w.run();
    expect(w.inbox.list({}).map(e => e.title)).toEqual([expect.stringContaining('new PR to review'), expect.stringContaining('a check failed'), expect.stringContaining('merged')]);
  });

  test('bots and the user themselves do not count as comments', async () => {
    const w = world();
    w.optIn();
    await w.run();
    w.pr.comments = ['claude', 'me', 'dependabot[bot]'];
    expect((await w.run())[w.team.id]).toMatchObject({ action: 'ok', told: 0 });
  });

  test('a team the daily budget paused is still watched; one the user paused is not', async () => {
    const w = world();
    w.optIn();
    await w.run();
    pauseAlwaysOn(w.store, w.team.id, { by: 'budget', reason: 'daily budget' });
    w.pr.comments = ['alice'];
    expect((await w.run())[w.team.id]).toMatchObject({ action: 'told', told: 1 });
    expect(w.inbox.list({})).toHaveLength(1);
    const user = world();
    user.optIn();
    pauseAlwaysOn(user.store, user.team.id, { by: 'user' });
    expect(await user.run()).toEqual({});
    expect(user.calls).toEqual([]);
  });

  test('the user pausing a team the budget already paused stops the gate', async () => {
    const w = world();
    w.optIn();
    await w.run();
    pauseAlwaysOn(w.store, w.team.id, { by: 'budget', reason: 'daily budget', now: new Date(NOW) });
    await w.run();
    const before = w.calls.length;
    pauseAlwaysOn(w.store, w.team.id, { by: 'user' });
    const team = w.store.get(w.team.id)!;
    expect(team.alwaysOn).toMatchObject({ pausedBy: 'user', pausedAt: new Date(NOW).toISOString() });
    expect(team.alwaysOn?.pauseReason).toBeUndefined();
    w.pr.comments = ['alice'];
    expect(await w.run()).toEqual({});
    expect(w.calls.length).toBe(before);
    expect(w.inbox.list({})).toHaveLength(0);
  });

  test('a paused team is skipped; a failing gh is counted and told once after six runs', async () => {
    const w = world();
    w.optIn();
    pauseAlwaysOn(w.store, w.team.id, { by: 'user' });
    expect(await w.run()).toEqual({});
    const broken = world();
    broken.optIn();
    const bad: Exec = async () => ({ code: 1, stdout: '', stderr: 'not logged in', timedOut: false });
    const teller = new Teller({ inbox: broken.inbox, now: () => NOW, notify: { exec: broken.notifications.exec, platform: 'darwin', env: { PATH: '/nowhere' }, extraDirs: [] } });
    for (let i = 0; i < 8; i++) expect((await runGates({ store: broken.store, teller, exec: bad, gh: 'gh' }))[broken.team.id]).toMatchObject({ action: 'error' });
    expect(broken.inbox.list({})).toHaveLength(1);
    expect(broken.inbox.list({})[0]!.title).toContain('cannot read GitHub');
  });

  test('config narrows the scope: another repository is ignored', async () => {
    const w = world();
    w.optIn({ repos: ['x/y'] });
    expect((await w.run())[w.team.id]).toMatchObject({ action: 'baseline', tracked: 0 });
    expect(existsSync(join(w.folder, 'pr-gate.json'))).toBe(true);
    expect(JSON.parse(readFileSync(join(w.folder, 'pr-gate.json'), 'utf8')).prs).toEqual({});
  });
});

describe('diff', () => {
  const base: PrSnapshot = { repo: 'o/r', number: 1, url: 'u', title: 't', author: 'a', state: 'open', head: 'aaaaaaa', failing: [], reviews: {}, comments: 0, inline: 0 };
  test('nothing changed: no events; an approval is one event', () => {
    expect(diff(base, base)).toEqual([]);
    expect(diff(base, { ...base, reviews: { bob: 'APPROVED' } }).map(e => e.text)).toEqual(['bob approved.']);
  });
});

describe('the gate wakes the orchestrator for a PR that needs a review, with no model poll (G7)', () => {
  test('the baseline and a quiet run wake nobody; a new PR, new commits, a failed check and a review each wake it with the PR in the note', async () => {
    const w = world({ reviewRequested: false });
    w.optIn();
    await w.run();
    await w.run();
    expect(w.wakes).toEqual([]);
    w.pr.reviewRequested = true;
    await w.run();
    expect(w.wakes).toHaveLength(1);
    expect(w.wakes[0]!.teamId).toBe(w.team.id);
    expect(w.wakes[0]!.text).toMatch(/^\[team\] PR gate: r#7 \(https:\/\/github.com\/o\/r\/pull\/7\): new on your review list/);
    w.pr.head = 'bbbbbbb2';
    await w.run();
    w.pr.checks = [{ name: 'lint', conclusion: 'FAILURE', status: 'COMPLETED' }];
    await w.run();
    w.pr.reviews = [{ author: { login: 'alice' }, state: 'APPROVED' }];
    await w.run();
    expect(w.wakes.map(x => x.text.match(/: (new commits|a check failed|alice approved|new on)/)?.[1])).toEqual(['new on', 'new commits', 'a check failed', 'alice approved']);
  });

  test('a comment and a merge only go to the inbox', async () => {
    const w = world();
    w.optIn();
    await w.run();
    w.pr.comments = ['alice'];
    await w.run();
    w.pr.state = 'MERGED';
    await w.run();
    expect(w.inbox.list({})).toHaveLength(2);
    expect(w.wakes).toEqual([]);
  });

  test('a team the budget paused is told but not woken; a wake that fails does not stop the gate or the inbox entry', async () => {
    const w = world();
    w.optIn();
    await w.run();
    pauseAlwaysOn(w.store, w.team.id, { by: 'budget', reason: 'daily budget' });
    w.pr.head = 'bbbbbbb2';
    expect((await w.run())[w.team.id]).toMatchObject({ action: 'told', told: 1 });
    expect(w.wakes).toEqual([]);
    const f = world();
    f.optIn();
    await f.run();
    f.wakeFails.on = true;
    f.pr.head = 'bbbbbbb2';
    expect((await f.run())[f.team.id]).toMatchObject({ action: 'told', told: 1 });
    expect(f.inbox.list({})).toHaveLength(1);
  });

  test('the plugin gives the gate job the wake', () => {
    expect(readFileSync(join(__dirname, '../../index.server.ts'), 'utf8')).toMatch(/runGates\(\{ store, teller, log, wake: wakeOrchestrator \}\)/);
    expect(readFileSync(join(__dirname, '../../index.server.ts'), 'utf8')).toMatch(/const team = store\.get\(teamId\);\s*(\/\/[^\n]*\n\s*)?if \(!team \|\| isPaused\(team\)\) return;/);
  });
});
