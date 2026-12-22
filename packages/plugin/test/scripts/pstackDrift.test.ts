// G11 guard 5: scripts/pstack-drift.mjs compares the pinned upstream files with upstream and only reports; it never gates, never calls a model and never writes.
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { compareUrl, drift, format, groupRows, httpFetch, main, parsePin, parseRows, rawUrl, sha256, type FetchFile } from '../../../../scripts/pstack-drift.mjs';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..');
const PIN = 'aa9d1dfec8a1e0a24e6cd71fb4f85d8ce66e75cb';
const A = 'pstack/skills/a/SKILL.md';
const B = 'pstack/skills/b/SKILL.md';
const C = 'pstack/skills/c/SKILL.md';
const D = 'pstack/skills/d/SKILL.md';
const text = { [A]: 'alpha\n', [B]: 'beta\n', [C]: 'gamma\n', [D]: 'delta\n' };
const table = [
  '| Our file | Upstream file (under `cursor/plugins`) | Bytes | sha256 at the pin | How | What we kept |',
  '|---|---|---|---|---|---|',
  ...[['pack/one.md', A], ['pack/two.md', A], ['pack/two.md', B], ['pack/three.md', C], ['pack/four.md', D]].map(([ours, up]) => `| \`${ours}\` | \`${up}\` | 6 | \`${sha256(text[up as keyof typeof text])}\` | rewritten | kept: a | pipe |`),
].join('\n');
const rows = parseRows(table);

const serve = (files: Record<string, string | number | Error>): FetchFile & { calls: string[] } => {
  const calls: string[] = [];
  const fetchFile = async (url: string) => {
    calls.push(url);
    const hit = files[url.replace(rawUrl('main', ''), '')];
    if (hit instanceof Error) throw hit;
    if (typeof hit === 'number') return { status: hit, body: '' };
    return hit === undefined ? { status: 404, body: '' } : { status: 200, body: Buffer.from(hit) };
  };
  return Object.assign(fetchFile, { calls });
};

describe('the table and the pin', () => {
  test('parseRows takes the mapping rows and nothing else', () => {
    expect(rows.map(row => [row.ours, row.upstream, row.sha256])).toEqual([
      ['pack/one.md', A, sha256(text[A])], ['pack/two.md', A, sha256(text[A])], ['pack/two.md', B, sha256(text[B])],
      ['pack/three.md', C, sha256(text[C])], ['pack/four.md', D, sha256(text[D])],
    ]);
    expect(parseRows('| Id | Our decision |\n|---|---|\n| D1 | One flat team |\n')).toEqual([]);
  });

  test('parsePin reads key: value lines', () => {
    expect(parsePin(readFileSync(join(REPO, 'docs/upstream/pstack/PIN'), 'utf8'))).toMatchObject({ repo: 'cursor/plugins', folder: 'pstack', sha: PIN });
  });

  test('one entry for an upstream path that several of our files use', () => {
    expect(groupRows(rows).map(entry => [entry.upstream, entry.ours])).toEqual([
      [A, ['pack/one.md', 'pack/two.md']], [B, ['pack/two.md']], [C, ['pack/three.md']], [D, ['pack/four.md']],
    ]);
  });

  test('urls', () => {
    expect(rawUrl('main', A)).toBe(`https://raw.githubusercontent.com/cursor/plugins/main/${A}`);
    expect(compareUrl(PIN, 'main')).toBe('https://github.com/cursor/plugins/compare/aa9d1df...main');
  });
});

describe('drift', () => {
  test('sorts each upstream file into unchanged, changed, missing and unreachable, fetching each path once', async () => {
    const fetchFile = serve({ [A]: text[A], [B]: 'beta, edited\n', [C]: 500, [D]: new Error('offline') });
    const report = await drift({ rows, pin: PIN, fetchFile });
    expect(report.results.map(result => [result.upstream, result.status])).toEqual([[A, 'unchanged'], [B, 'changed'], [C, 'unreachable'], [D, 'unreachable']]);
    expect(report.results[1]).toMatchObject({ current: sha256('beta, edited\n'), pinned: sha256(text[B]) });
    expect(report.results[2].detail).toBe('HTTP 500');
    expect(report.results[3].detail).toBe('offline');
    expect(fetchFile.calls).toHaveLength(4);
    expect((await drift({ rows, pin: PIN, fetchFile: serve({}) })).results.map(result => result.status)).toEqual(['missing', 'missing', 'missing', 'missing']);
  });

  test('the report names the counts, the compare URL for a change, and the files of ours it touches', async () => {
    const out = format(await drift({ rows, pin: PIN, fetchFile: serve({ [A]: text[A], [B]: 'beta, edited\n' }) }));
    expect(out).toContain('4 upstream files: 1 unchanged, 1 changed, 2 missing.');
    expect(out).toContain(`changed     ${B}  https://github.com/cursor/plugins/compare/aa9d1df...main`);
    expect(out).toContain(`unchanged   ${A}\n`);
    expect(out).toContain('ours: pack/two.md');
    expect(out).not.toContain('unreachable');
  });

  test('a ref other than main is fetched and named', async () => {
    const urls: string[] = [];
    const report = await drift({ rows, pin: PIN, ref: 'abc1234', fetchFile: async url => { urls.push(url); return { status: 200, body: text[A] }; } });
    expect(urls[0]).toBe(rawUrl('abc1234', A));
    expect(report.compare).toBe('https://github.com/cursor/plugins/compare/aa9d1df...abc1234');
  });

  test('httpFetch returns the status and the bytes', async () => {
    const fake = vi.fn(async () => new Response('hello', { status: 200 }));
    vi.stubGlobal('fetch', fake);
    try {
      const got = await httpFetch('https://example.invalid/x');
      expect(got.status).toBe(200);
      expect(got.body.toString()).toBe('hello');
      expect(fake).toHaveBeenCalledWith('https://example.invalid/x');
    } finally { vi.unstubAllGlobals(); }
  });
});

describe('the real table', () => {
  test('every row of docs/upstream/pstack/UPSTREAM.md is unchanged when upstream serves the snapshot', async () => {
    const folder = join(REPO, 'docs/upstream/pstack');
    const real = parseRows(readFileSync(join(folder, 'UPSTREAM.md'), 'utf8'));
    expect(real.length).toBeGreaterThan(20);
    const fetchFile: FetchFile = async url => ({ status: 200, body: readFileSync(join(folder, 'snapshot', `${url.replace(rawUrl('main', ''), '')}.txt`)) });
    const report = await drift({ rows: real, pin: PIN, fetchFile });
    expect(report.results.length).toBe(new Set(real.map(row => row.upstream)).size);
    expect(report.results.filter(result => result.status !== 'unchanged')).toEqual([]);
  });
});

describe('main', () => {
  let root: string;
  let out: string[];
  let err: string[];
  const deps = (fetchFile: FetchFile) => ({ root, fetchFile, write: (line: string) => out.push(line), fail: (line: string) => err.push(line) });
  const listing = (dir: string): string[] => readdirSync(dir, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile()).map(entry => join(entry.parentPath, entry.name)).sort();
  const snapshotOf = (dir: string) => Object.fromEntries(listing(dir).map(path => [path, readFileSync(path, 'utf8')]));

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'agent-teams-measure-'));
    mkdirSync(join(root, 'docs/upstream/pstack'), { recursive: true });
    writeFileSync(join(root, 'docs/upstream/pstack/UPSTREAM.md'), table);
    writeFileSync(join(root, 'docs/upstream/pstack/PIN'), `repo: cursor/plugins\nsha: ${PIN}\n`);
    out = [];
    err = [];
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  test('exits 0 with a report whether files are unchanged, changed or missing, and writes nothing', async () => {
    const before = snapshotOf(root);
    for (const files of [text, { [A]: 'x' }, {}] as Array<Record<string, string>>) {
      out = [];
      expect(await main([], deps(serve(files)))).toBe(0);
      expect(out[0]).toContain('# pstack drift: pin aa9d1df against main');
    }
    expect(snapshotOf(root)).toEqual(before);
    expect(err).toEqual([]);
  });

  test('never touches the network on its own account: only the injected fetch is called', async () => {
    const fake = vi.fn(async () => { throw new Error('network used'); });
    vi.stubGlobal('fetch', fake);
    try {
      const fetchFile = serve({ [A]: text[A] });
      await main(['--to', 'abc1234'], deps(fetchFile));
      expect(fake).not.toHaveBeenCalled();
      expect(fetchFile.calls.every(url => url.startsWith('https://raw.githubusercontent.com/cursor/plugins/'))).toBe(true);
    } finally { vi.unstubAllGlobals(); }
  });

  test('--json prints the rows, --to names the ref', async () => {
    expect(await main(['--json', '--to', 'abc1234'], deps(serve({})))).toBe(0);
    const parsed = JSON.parse(out[0]);
    expect(parsed).toMatchObject({ pin: PIN, ref: 'abc1234', compare: 'https://github.com/cursor/plugins/compare/aa9d1df...abc1234' });
    expect(parsed.results).toHaveLength(4);
  });

  test('a bad argument exits 2, an unreadable table exits 1, --help prints the usage', async () => {
    expect(await main(['--nope'], deps(serve({})))).toBe(2);
    expect(await main(['--to'], deps(serve({})))).toBe(2);
    expect(await main([], { ...deps(serve({})), root: join(root, 'missing') })).toBe(1);
    writeFileSync(join(root, 'docs/upstream/pstack/PIN'), 'repo: cursor/plugins\n');
    expect(await main([], deps(serve({})))).toBe(1);
    out = [];
    expect(await main(['--help'], deps(serve({})))).toBe(0);
    expect(out[0]).toContain('node scripts/pstack-drift.mjs');
    expect(err.length).toBe(4);
  });

  test('the script holds no model call, no write and no process start', () => {
    const source = readFileSync(join(REPO, 'scripts/pstack-drift.mjs'), 'utf8');
    expect(source).not.toMatch(/writeFile|appendFile|mkdir|unlink|rmSync|child_process|execFile|spawn|anthropic|openai/i);
  });
});
