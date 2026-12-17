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
    const a = await inbox.append({ team: 't1', name: 'PR watch', kind: 'pr', title: 'PR 12 needs changes', summary: 'two checks failed', url: 'https://github.com/o/r/pull/12' });
    tick(1000);
    const b = await inbox.append({ team: 't2', kind: 'budget', title: 'Budget' });
    expect(a).toMatchObject({ team: 't1', name: 'PR watch', kind: 'pr', title: 'PR 12 needs changes', summary: 'two checks failed', url: 'https://github.com/o/r/pull/12', read: false, ts: new Date(NOW).toISOString() });
    expect(a.id).toMatch(/^inb_/);
    expect(inbox.list().map(e => e.id)).toEqual([a.id, b.id]);
    expect(readFileSync(inbox.file, 'utf8').trim().split('\n')).toHaveLength(2);
  });

  test('lists since a time, by team, unread only and the newest n', async () => {
    const { inbox, tick } = make();
    const first = await inbox.append({ team: 't1', kind: 'pr', title: 'one' });
    tick(60_000);
    const second = await inbox.append({ team: 't2', kind: 'pr', title: 'two' });
    tick(60_000);
    const third = await inbox.append({ team: 't1', kind: 'pr', title: 'three' });
    expect(inbox.list({ since: NOW }).map(e => e.id)).toEqual([second.id, third.id]);
    expect(inbox.list({ since: new Date(NOW + 60_000).toISOString() }).map(e => e.id)).toEqual([third.id]);
    expect(inbox.list({ team: 't1' }).map(e => e.id)).toEqual([first.id, third.id]);
    expect(inbox.list({ limit: 1 }).map(e => e.id)).toEqual([third.id]);
    await inbox.markRead({ ids: [first.id] });
    expect(inbox.list({ unread: true }).map(e => e.id)).toEqual([second.id, third.id]);
    expect(inbox.unreadCount('t1')).toBe(1);
  });

  test('marks read by id, by team and up to a time; the rest stays unread and nothing selected marks nothing', async () => {
    const { inbox, tick } = make();
    const a = await inbox.append({ team: 't1', kind: 'pr', title: 'a' });
    tick(1000);
    const b = await inbox.append({ team: 't2', kind: 'pr', title: 'b' });
    tick(1000);
    const c = await inbox.append({ team: 't1', kind: 'pr', title: 'c' });
    expect(await inbox.markRead({})).toBe(0);
    expect(await inbox.markRead({ ids: [] })).toBe(0);
    expect(await inbox.markRead({ ids: [b.id] })).toBe(1);
    expect(await inbox.markRead({ ids: [b.id] })).toBe(0);
    expect(await inbox.markRead({ team: 't1', upTo: a.ts })).toBe(1);
    expect(inbox.list({ unread: true }).map(e => e.id)).toEqual([c.id]);
    expect(await inbox.markRead({ team: 't1' })).toBe(1);
    expect(inbox.unreadCount()).toBe(0);
    expect(inbox.list()).toHaveLength(3);
  });

  test('skips a line it cannot read and keeps it when it rewrites', async () => {
    const { inbox } = make();
    const a = await inbox.append({ team: 't1', kind: 'pr', title: 'a' });
    writeFileSync(inbox.file, `not json\n${readFileSync(inbox.file, 'utf8')}{"id":"x"\n`);
    expect(inbox.list().map(e => e.id)).toEqual([a.id]);
    expect(await inbox.markRead({ ids: [a.id] })).toBe(1);
    expect(inbox.list()[0]?.read).toBe(true);
  });

  test('cleans what it is given: secrets masked, newlines and control characters dropped, lengths capped, a link only if it is a web address', async () => {
    const { inbox } = make();
    const entry = await inbox.append({ team: 't1', kind: 'PR Review!', title: 'line one\nline two\u0007 token=abcdef123456', summary: 'x'.repeat(2000), url: 'javascript:alert(1)' });
    expect(entry.kind).toBe('pr-review-');
    expect(entry.title).toBe('line one line two token=[redacted]');
    expect(entry.summary.length).toBeLessThanOrEqual(600);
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
