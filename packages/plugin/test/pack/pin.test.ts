// The pin is a record, and it must agree with itself: PIN, NOTICE, the header line of each derived file, and the table of UPSTREAM.md against the snapshot.
import { createHash } from 'node:crypto';
import { existsSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, test } from 'vitest';
import { HEADER, PACK, packMarkdown, read, REPO, UPSTREAM, walk } from './helpers';

const pin = Object.fromEntries(read(join(UPSTREAM, 'PIN')).split('\n').filter(Boolean).map(line => [line.slice(0, line.indexOf(':')), line.slice(line.indexOf(':') + 1).trim()]));
const rows = read(join(UPSTREAM, 'UPSTREAM.md')).split('\n').filter(line => line.startsWith('| `packages/plugin/')).map(line => {
  const [, ours, upstream, size, sha, how] = line.split('|').map(cell => cell.trim());
  return { ours: ours.replace(/`/g, ''), upstream: upstream.replace(/`/g, ''), size: Number(size), sha: sha.replace(/`/g, ''), how };
});

describe('the pin', () => {
  test('names a full commit, the version and the license', () => {
    expect(pin.repo).toBe('cursor/plugins');
    expect(pin.sha).toMatch(/^[0-9a-f]{40}$/);
    expect(pin.version).toMatch(/^\d+\.\d+\.\d+$/);
    expect(pin.license).toContain('MIT');
  });

  test('NOTICE, the header line of every derived file and UPSTREAM.md name the same commit', () => {
    const notice = read(join(PACK, 'NOTICE'));
    expect(notice).toContain(pin.sha);
    expect(notice).toContain(pin.version);
    for (const file of packMarkdown()) expect(pin.sha.startsWith(HEADER.exec(read(file))?.[1] ?? 'no header'), relative(REPO, file)).toBe(true);
    expect(read(join(UPSTREAM, 'UPSTREAM.md'))).toContain(pin.sha);
  });

  test('NOTICE carries pstack\'s license text as it is in the pin', () => {
    expect(read(join(PACK, 'NOTICE'))).toContain(read(join(UPSTREAM, 'LICENSE')).trim());
    expect(read(join(UPSTREAM, 'LICENSE'))).toContain('Copyright (c) 2026 Lauren Tan');
  });
});

describe('the table of UPSTREAM.md', () => {
  test('has rows, and every upstream file in it is in the snapshot with that size and sha256', () => {
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) {
      const file = join(UPSTREAM, 'snapshot', `${row.upstream}.txt`);
      expect(existsSync(file), row.upstream).toBe(true);
      expect(statSync(file).size, row.upstream).toBe(row.size);
      expect(createHash('sha256').update(Buffer.from(read(file), 'utf8')).digest('hex'), row.upstream).toBe(row.sha);
    }
  });

  test('every row names a file of ours that exists, and every rule file and playbook has a row (no orphan either way)', () => {
    for (const row of rows) expect(existsSync(join(REPO, row.ours)), row.ours).toBe(true);
    const derived = packMarkdown().map(file => relative(REPO, file));
    expect(derived.filter(file => !rows.some(row => row.ours === file))).toEqual([]);
    expect([...new Set(rows.map(row => row.ours))].filter(file => file.startsWith('packages/plugin/pack/') && !derived.includes(file))).toEqual([]);
  });

  test('a row for a marked region names ids that are in that file, and every region id in our files has a row', () => {
    const regionRows = rows.filter(row => row.how.startsWith('region '));
    expect(regionRows.length).toBeGreaterThan(0);
    for (const row of regionRows) {
      const ids = [...read(join(REPO, row.ours)).matchAll(/<!-- pstack:begin ([A-Z0-9 ]+) \(/g)].flatMap(m => m[1].trim().split(' '));
      expect(ids, row.ours).toContain(row.how.replace('region ', ''));
    }
    for (const file of ['packages/plugin/agents/orchestrator.md']) {
      const ids = [...read(join(REPO, file)).matchAll(/<!-- pstack:begin ([A-Z0-9 ]+) \(/g)].flatMap(m => m[1].trim().split(' '));
      for (const id of ids) expect(regionRows.some(row => row.ours === file && row.how === `region ${id}`), id).toBe(true);
    }
  });

  test('the snapshot holds only files the table names (and the license)', () => {
    const named = new Set(rows.map(row => `snapshot/${row.upstream}.txt`));
    const held = walk(join(UPSTREAM, 'snapshot')).map(file => relative(UPSTREAM, file));
    expect(held.filter(file => !named.has(file))).toEqual([]);
  });
});
