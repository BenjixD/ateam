#!/usr/bin/env node
// Read-only report on how far pstack's upstream files have moved from the pin. It reads the table in docs/upstream/pstack/UPSTREAM.md (our file,
// upstream path, sha256 at the pin) and PIN, fetches each upstream path from raw.githubusercontent.com, and prints one line each: `unchanged`,
// `changed` (with a compare URL from the pin) or `missing` (the path is gone at that ref; `unreachable` when the fetch itself failed). It is a report,
// never a gate: it exits 0 whatever it finds, calls no model, and writes nothing but stdout. A changed file is read by a person and rewritten,
// never taken as is (docs/upstream/pstack/UPSTREAM.md, "Bumping the pin").
//
//   node scripts/pstack-drift.mjs [--to <ref>] [--json]
//
//   --to    the branch or commit to compare the pin with (default: main).
//   --json  print the rows as JSON instead of Markdown.
//
// pinned upstream check after pstack's `aa9d1df` (cursor/plugins, MIT, Lauren Tan); rewritten, nothing of pstack is run. Team rules win over this file.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const UPSTREAM_REPO = 'cursor/plugins';
const ROW = /^\|\s*`([^`]+)`\s*\|\s*`([^`]+)`\s*\|\s*(\d+)\s*\|\s*`([0-9a-f]{64})`\s*\|/;

export const sha256 = body => createHash('sha256').update(body).digest('hex');

/** The mapping rows of UPSTREAM.md, one per (our file, upstream file). */
export const parseRows = markdown => markdown.split('\n').flatMap(line => {
  const match = ROW.exec(line);
  return match ? [{ ours: match[1], upstream: match[2], bytes: Number(match[3]), sha256: match[4] }] : [];
});

/** The `key: value` lines of PIN. */
export const parsePin = text => Object.fromEntries(text.split('\n').flatMap(line => {
  const match = /^([\w-]+):\s*(.*)$/.exec(line.trim());
  return match ? [[match[1], match[2]]] : [];
}));

export const rawUrl = (ref, path) => `https://raw.githubusercontent.com/${UPSTREAM_REPO}/${ref}/${path}`;
export const compareUrl = (pin, ref) => `https://github.com/${UPSTREAM_REPO}/compare/${pin.slice(0, 7)}...${ref}`;

/** The default fetch: `{ status, body }`, with the body as bytes. A network failure throws. */
export const httpFetch = async url => {
  const response = await fetch(url);
  return { status: response.status, body: Buffer.from(await response.arrayBuffer()) };
};

/** One entry for each upstream path (a path that feeds several of our files is fetched once), in table order. */
export const groupRows = rows => {
  const byPath = new Map();
  for (const row of rows) {
    const entry = byPath.get(row.upstream) ?? { upstream: row.upstream, pinned: row.sha256, ours: [] };
    if (!entry.ours.includes(row.ours)) entry.ours.push(row.ours);
    byPath.set(row.upstream, entry);
  }
  return [...byPath.values()];
};

/** Fetches every upstream path at `ref` and compares it with the pinned hash. Never throws for a single file. */
export async function drift({ rows, pin, ref = 'main', fetchFile = httpFetch }) {
  const entries = groupRows(rows);
  const results = await Promise.all(entries.map(async entry => {
    try {
      const { status, body } = await fetchFile(rawUrl(ref, entry.upstream));
      if (status === 404) return { ...entry, status: 'missing' };
      if (status !== 200) return { ...entry, status: 'unreachable', detail: `HTTP ${status}` };
      return { ...entry, status: sha256(body) === entry.pinned ? 'unchanged' : 'changed', current: sha256(body) };
    } catch (error) {
      return { ...entry, status: 'unreachable', detail: error instanceof Error ? error.message : String(error) };
    }
  }));
  return { pin, ref, compare: compareUrl(pin, ref), results };
}

export function format({ pin, ref, compare, results }) {
  const count = status => results.filter(result => result.status === status).length;
  const lines = [
    `# pstack drift: pin ${pin.slice(0, 7)} against ${ref}`,
    '',
    `${results.length} upstream files: ${count('unchanged')} unchanged, ${count('changed')} changed, ${count('missing')} missing${count('unreachable') ? `, ${count('unreachable')} unreachable` : ''}.`,
    `Compare: ${compare}`,
    '',
  ];
  for (const result of results) {
    const detail = result.status === 'changed' ? `  ${compare}` : result.detail ? `  (${result.detail})` : '';
    lines.push(`${result.status.padEnd(11)} ${result.upstream}${detail}`);
    if (result.status !== 'unchanged') lines.push(`${' '.repeat(12)}ours: ${result.ours.join(', ')}`);
  }
  return lines.join('\n');
}

/** Returns the exit code: 0 for any report, 2 for a bad argument, 1 when the table or PIN cannot be read. */
export async function main(argv, deps = {}) {
  const write = deps.write ?? (text => process.stdout.write(`${text}\n`));
  const fail = deps.fail ?? (text => process.stderr.write(`${text}\n`));
  const root = deps.root ?? ROOT;
  let ref = 'main';
  let json = false;
  const args = [...argv];
  while (args.length) {
    const arg = args.shift();
    if (arg === '--to') { ref = args.shift(); if (!ref) { fail('error: --to needs a branch or commit'); return 2; } }
    else if (arg === '--json') json = true;
    else if (arg === '-h' || arg === '--help') {
      write(readFileSync(fileURLToPath(import.meta.url), 'utf8').split('\n').slice(1, 12).map(line => line.replace(/^\/\/ ?/, '')).join('\n'));
      return 0;
    } else { fail(`error: unknown option: ${arg}`); return 2; }
  }
  let rows;
  let pin;
  try {
    const folder = join(root, 'docs', 'upstream', 'pstack');
    rows = parseRows(readFileSync(join(folder, 'UPSTREAM.md'), 'utf8'));
    pin = parsePin(readFileSync(join(folder, 'PIN'), 'utf8')).sha;
  } catch (error) {
    fail(`error: cannot read docs/upstream/pstack: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
  if (!pin || !rows.length) { fail('error: no pin or no rows in docs/upstream/pstack'); return 1; }
  const report = await drift({ rows, pin, ref, fetchFile: deps.fetchFile });
  write(json ? JSON.stringify(report, null, 2) : format(report));
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = await main(process.argv.slice(2));
