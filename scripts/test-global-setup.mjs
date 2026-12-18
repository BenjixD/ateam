// The `globalSetup` of packages/plugin and packages/tui: what every vitest run of the suites does once, before and after its files.
//
// 1. A full run takes one of the machine's 2 slots (full-run-lock.mjs); a run of selected files takes none.
// 2. Every run gets a temp folder of its own: TMPDIR points at it while the run goes (the workers inherit it, and `os.tmpdir()` reads it),
//    so the folders the tests make with mkdtemp land inside it and go with it when the run ends. Tests leaked about 140 folders a run.
//    A run that was killed leaves its folder; the next run removes the folders of runs whose process is gone.
import { mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { acquire, alive, isFullRun } from './full-run-lock.mjs';

export const RUN_PREFIX = 'agent-teams-testrun-';
/** `agent-teams-testrun-<pid>-<the 6 characters mkdtemp adds>`: the folder of one run. */
const RUN_FOLDER = /^agent-teams-testrun-(\d+)-[A-Za-z0-9]{6}$/;

/** Removes the run folders in `base` that belong to a process that is gone; returns their names. */
export function sweepDeadRuns(base, isAlive = alive) {
  const removed = [];
  let names = [];
  try { names = readdirSync(base); } catch { return removed; }
  for (const name of names) {
    const match = RUN_FOLDER.exec(name);
    if (!match || isAlive(Number(match[1]))) continue;
    try { rmSync(join(base, name), { recursive: true, force: true }); removed.push(name); } catch { /* left for the next run */ }
  }
  return removed;
}

/** Makes this run's temp folder and points TMPDIR at it; returns a function that undoes both. */
export function ownTmp(env = process.env, base = tmpdir()) {
  sweepDeadRuns(base);
  mkdirSync(base, { recursive: true });
  const root = mkdtempSync(join(base, `${RUN_PREFIX}${process.pid}-`));
  const before = env.TMPDIR;
  env.TMPDIR = root;
  let done = false;
  const undo = () => {
    if (done) return;
    done = true;
    if (before === undefined) delete env.TMPDIR; else env.TMPDIR = before;
    rmSync(root, { recursive: true, force: true });
  };
  process.once('exit', undo);
  return undo;
}

export default async function setup() {
  const args = process.argv.slice(2);
  const release = isFullRun(args) ? await acquire({ command: `vitest ${args.join(' ') || 'run'}`.trim() }) : undefined;
  const undo = ownTmp();
  return () => { undo(); release?.(); };
}
