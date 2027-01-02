#!/usr/bin/env node
// One-off clean-up of the temp folders the agent-teams test suites leaked before each run got its own (test-global-setup.mjs).
//
//   node scripts/clean-test-tmp.mjs            list what would go (a dry run), with the count and the size
//   node scripts/clean-test-tmp.mjs --remove   list it, then remove it
//   --older-than <hours>  (default 1)   --dir <folder>  (default: the temp folder)
//
// Only folders whose name is exactly one of the suites' prefixes (listed below, one for each `mkdtemp` in the tests) followed by the 6
// random characters mkdtemp adds, and the run folders `agent-teams-testrun-<pid>-<6>` whose process is gone. Anything else in the temp
// folder, files and links included, is left alone: an `agent-teams-<something else>-xxxxxx` folder is not touched.
import { execFileSync } from 'node:child_process';
import { lstatSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const MKDTEMP = '[A-Za-z0-9]{6}';
/** The prefixes the plugin and tui tests pass to mkdtemp (test/shared/testTmp.test.ts checks that none is missing). */
export const TEST_PREFIXES = [
  ...['adopt', 'agent', 'amend', 'aoo', 'aoo-cmd', 'aoo-hung', 'aoo-install', 'autostart', 'autostart-home', 'autostart-run', 'autostart-state', 'bridge', 'bridgelog', 'brief', 'budget', 'catchup', 'command',
    'evidence', 'explicit', 'flow', 'follow', 'gate', 'grade', 'hung', 'identity', 'identity-flow', 'inbox', 'launch', 'lock', 'measure', 'models', 'oc', 'own', 'plugin', 'proceed', 'reload', 'replace',
    'retire', 'review-level', 'routing', 'setup', 'skills', 'store', 'tasks', 'tell', 'tell-fail', 'templates', 'tidy', 'tidycheck', 'tools', 'tui-install', 'wake', 'watchdog', 'watchdog-e2e', 'wt']
    .map(name => `agent-teams-${name}-`),
  'at-tui-', 'paseo-dot-',
];
export const TEST_FOLDER = new RegExp(`^(${TEST_PREFIXES.map(p => p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})${MKDTEMP}$`);
export const RUN_FOLDER = new RegExp(`^agent-teams-testrun-(\\d+)-${MKDTEMP}$`);

const alive = pid => { try { process.kill(pid, 0); return true; } catch (error) { return error?.code === 'EPERM'; } };

/** The folders in `dir` this script may remove: matching, real folders (not links), last changed more than `olderThanMs` before `now`. */
export function leftovers(dir, { olderThanMs = 3600_000, now = Date.now(), isAlive = alive } = {}) {
  const found = [];
  for (const name of readdirSync(dir)) {
    const run = RUN_FOLDER.exec(name);
    if (run ? isAlive(Number(run[1])) : !TEST_FOLDER.test(name)) continue;
    let info;
    try { info = lstatSync(join(dir, name)); } catch { continue; }
    if (!info.isDirectory() || now - info.mtimeMs <= olderThanMs) continue;
    found.push(join(dir, name));
  }
  return found;
}

/** Kilobytes the folders take (du, in batches). */
export function sizeKb(paths) {
  let total = 0;
  for (let i = 0; i < paths.length; i += 500) {
    let out = '';
    try { out = execFileSync('du', ['-sk', ...paths.slice(i, i + 500)], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 64 * 1024 * 1024 }); } catch (error) { out = error.stdout?.toString() ?? ''; }
    for (const line of out.split('\n')) total += Number(line.split('\t')[0]) || 0;
  }
  return total;
}

function main(argv) {
  const flag = name => argv.indexOf(name);
  const dir = flag('--dir') >= 0 ? argv[flag('--dir') + 1] : tmpdir();
  const hours = flag('--older-than') >= 0 ? Number(argv[flag('--older-than') + 1]) : 1;
  if (!dir || !(hours >= 0)) { console.error('usage: clean-test-tmp.mjs [--remove] [--older-than <hours>] [--dir <folder>]'); process.exit(2); }
  const found = leftovers(dir, { olderThanMs: hours * 3600_000 });
  const kb = sizeKb(found);
  console.log(`${found.length} leftover test folder(s) in ${dir} older than ${hours} h, ${(kb / 1024).toFixed(1)} MB:`);
  const byPrefix = new Map();
  for (const path of found) { const key = path.slice(dir.length + 1).replace(new RegExp(`-${MKDTEMP}$`), '').replace(/-\d+$/, ''); byPrefix.set(key, (byPrefix.get(key) ?? 0) + 1); }
  for (const [key, count] of [...byPrefix].sort((a, b) => b[1] - a[1])) console.log(`  ${String(count).padStart(6)}  ${key}-*`);
  if (!argv.includes('--remove')) { console.log('Nothing removed. Run again with --remove to remove them.'); return; }
  let removed = 0;
  for (const path of found) { try { rmSync(path, { recursive: true, force: true }); removed++; } catch (error) { console.error(`could not remove ${path}: ${error.message}`); } }
  console.log(`Removed ${removed} folder(s), freed about ${(kb / 1024).toFixed(1)} MB.`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main(process.argv.slice(2));
