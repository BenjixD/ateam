import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { Inbox } from '../../server/inbox';
import { NOW, tmp } from './helpers';

const make = () => {
  const root = tmp('inbox');
  let clock = NOW;
  const inbox = new Inbox({ file: join(root, 'inbox.jsonl'), now: () => clock });
  return { root, inbox, tick: (ms: number) => { clock += ms; } };
};

describe('Inbox', () => {
  test('appends entries as lines, unread, and lists them oldest first', async () => {
    const { inbox, tick } = make();
    const a = await inbox.append({ team: 't1', kind: 'pr', title: 'PR 12 needs changes', text: 'two checks failed', url: 'https://github.com/o/r/pull/12' });
    tick(1000);
    const b = await inbox.append({ team: 't2', kind: 'budget', title: 'Budget' });
    expect(a).toEqual({ at: new Date(NOW).toISOString(), team: 't1', kind: 'pr', title: 'PR 12 needs changes', text: 'two checks failed', url: 'https://github.com/o/r/pull/12' });
    expect(inbox.list().map(e => e.title)).toEqual([a.title, b.title]);
    // On disk exactly `{at, team, kind, title, text?, url?, read?}`: nothing else, and what is empty or false is left out.
    const lines = readFileSync(inbox.file, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    expect(lines).toEqual([a, { at: new Date(NOW + 1000).toISOString(), team: 't2', kind: 'budget', title: 'Budget' }]);
    expect(Object.keys(lines[1])).toEqual(['at', 'team', 'kind', 'title']);
  });

  test('lists since a time, by team, unread only and the newest n', async () => {
    const { inbox, tick } = make();
    const first = await inbox.append({ team: 't1', kind: 'pr', title: 'one' });
    tick(60_000);
    const second = await inbox.append({ team: 't2', kind: 'pr', title: 'two' });
    tick(60_000);
    const third = await inbox.append({ team: 't1', kind: 'pr', title: 'three' });
    expect(inbox.list({ since: NOW }).map(e => e.title)).toEqual(['two', 'three']);
    expect(inbox.list({ since: new Date(NOW + 60_000).toISOString() }).map(e => e.title)).toEqual(['three']);
    expect(inbox.list({ team: 't1' }).map(e => e.title)).toEqual(['one', 'three']);
    expect(inbox.list({ limit: 1 }).map(e => e.title)).toEqual(['three']);
    await inbox.markRead({ team: 't1', upTo: first.at });
    expect(inbox.list({ unread: true }).map(e => e.title)).toEqual(['two', 'three']);
    expect(JSON.parse(readFileSync(inbox.file, 'utf8').split('\n')[0]!)).toEqual({ at: first.at, team: 't1', kind: 'pr', title: 'one', read: true });
    expect(inbox.unreadCount('t1')).toBe(1);
  });

  test('marks read by team and up to a time; the rest stays unread and nothing selected marks nothing', async () => {
    const { inbox, tick } = make();
    const a = await inbox.append({ team: 't1', kind: 'pr', title: 'a' });
    tick(1000);
    await inbox.append({ team: 't2', kind: 'pr', title: 'b' });
    tick(1000);
    await inbox.append({ team: 't1', kind: 'pr', title: 'c' });
    expect(await inbox.markRead({})).toBe(0);
    expect(await inbox.markRead({ team: 't2' })).toBe(1);
    expect(await inbox.markRead({ team: 't2' })).toBe(0);
    expect(await inbox.markRead({ team: 't1', upTo: a.at })).toBe(1);
    expect(inbox.list({ unread: true }).map(e => e.title)).toEqual(['c']);
    expect(await inbox.markRead({ team: 't1' })).toBe(1);
    expect(inbox.unreadCount()).toBe(0);
    expect(inbox.list()).toHaveLength(3);
  });

  test('skips a line it cannot read and keeps it when it rewrites', async () => {
    const { inbox } = make();
    await inbox.append({ team: 't1', kind: 'pr', title: 'a' });
    writeFileSync(inbox.file, `not json\n${readFileSync(inbox.file, 'utf8')}{"at":"x"\n`);
    expect(inbox.list().map(e => e.title)).toEqual(['a']);
    expect(await inbox.markRead({ team: 't1' })).toBe(1);
    expect(inbox.list()[0]?.read).toBe(true);
  });

  test('cleans what it is given: secrets masked, newlines and control characters dropped, lengths capped, a link only if it is a web address', async () => {
    const { inbox } = make();
    const entry = await inbox.append({ team: 't1', kind: 'PR Review!', title: 'line one\nline two\u0007 token=abcdef123456', text: 'x'.repeat(2000), url: 'javascript:alert(1)' });
    expect(entry.kind).toBe('pr-review-');
    expect(entry.title).toBe('line one line two token=[redacted]');
    expect(entry.text!.length).toBeLessThanOrEqual(600);
    expect(entry.url).toBeUndefined();
    expect(readFileSync(inbox.file, 'utf8')).not.toContain('abcdef123456');
  });

  test('appends from two writers without losing an entry, and marking read does not drop a concurrent append', async () => {
    const { inbox } = make();
    const other = new Inbox({ file: inbox.file });
    await Promise.all([
      ...Array.from({ length: 20 }, (_, i) => inbox.append({ team: 't1', kind: 'pr', title: `a${i}` })),
      ...Array.from({ length: 20 }, (_, i) => other.append({ team: 't2', kind: 'pr', title: `b${i}` })),
      inbox.markRead({ team: 't1' }),
    ]);
    expect(inbox.list()).toHaveLength(40);
    expect(existsSync(join(inbox.file, '..', 'inbox.lock'))).toBe(false);
  });

  test('an empty inbox lists nothing', () => {
    expect(make().inbox.list()).toEqual([]);
  });
});
