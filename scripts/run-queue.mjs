// A first-come, first-served queue with N places, shared by processes on one machine through a folder. Used by full-run-lock.mjs to
// limit full test runs; written to stand alone, so a command such as `agent-teams test` can use it.
//
// A process that wants a place takes a ticket: a file `<number>-<nonce>.json` in the folder (the number is 10 digits, the nonce random;
// the file holds the pid, the start time of that process, and what it is doing). The tickets of the processes that are alive, in
// number order (a tie: by nonce), are the queue: the first N hold a place, the rest wait their turn and are never overtaken. A process
// gives its place back by removing its own ticket.
//
// Why this is safe with no lock of its own:
// - Every ticket has a name of its own, made whole in a temporary file and renamed into place: a reader never sees half a ticket, and
//   a removal of a ticket by name can never hit another process's ticket, whatever happens in between (there is no check-then-remove
//   on a name that someone else may take over).
// - A process takes the number above the highest it sees. After its ticket is in place it looks again: if another ticket has the same
//   number or a higher one, it scanned before that ticket appeared (it was slow), so its ticket could sit in front of a process that
//   may already hold a place. It removes its ticket and asks again. So a ticket that stays has a number above every ticket that was
//   in place before it, and nobody that holds a place can have one added ahead of it: at most N hold places at any time.
//   (Two that collide may both withdraw; each waits a random few milliseconds and tries again.)
// - A ticket whose process is dead (its pid is gone, or the pid now belongs to a process that started at another time) is ignored by
//   everyone and removed by whoever finds it.
import { execFileSync } from 'node:child_process';
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';

const POLL_MS = 1000;
const TELL_EVERY_MS = 30_000;
/** A ticket file that cannot be read is a stranger's or a broken one: counted for this long, then stale. */
const UNREADABLE_GRACE_MS = 5000;
/** A temporary file of a ticket that never got linked (its process died in between). */
const TMP_GRACE_MS = 60_000;

export const alive = pid => {
  try { process.kill(pid, 0); return true; } catch (error) { return error?.code === 'EPERM'; }
};

/** When the process started, as `ps` says it (a string to compare, not to read); undefined when it cannot be told. */
export function startedAt(pid) {
  try { return execFileSync('ps', ['-o', 'lstart=', '-p', String(pid)], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() || undefined; } catch { return undefined; }
}

const defaultDeps = () => ({ pid: process.pid, alive, startedAt, now: () => Date.now(), sleep: ms => new Promise(resolve => setTimeout(resolve, ms)), write: text => process.stderr.write(text) });

const TICKET = /^(\d{10})-([0-9a-f]{12})\.json$/;

const readTicket = file => {
  try {
    const ticket = JSON.parse(readFileSync(file, 'utf8'));
    return ticket && Number.isInteger(ticket.pid) ? ticket : undefined;
  } catch { return undefined; }
};

/** The tickets in the folder, in number order: `{ seq, file, ticket }` (`ticket` is undefined for a file that cannot be read). */
function tickets(dir) {
  let names = [];
  try { names = readdirSync(dir); } catch { return []; }
  return names.flatMap(name => { const m = TICKET.exec(name); return m ? [{ seq: Number(m[1]), name, file: join(dir, name) }] : []; })
    .sort((a, b) => a.seq - b.seq || (a.name < b.name ? -1 : 1))
    .map(entry => ({ ...entry, ticket: readTicket(entry.file) }));
}

/** Whether the process that made the ticket is gone, or its pid is now another process. */
function isStale({ file, ticket }, deps) {
  if (!ticket) {
    try { return deps.now() - statSync(file).mtimeMs > UNREADABLE_GRACE_MS; } catch { return false; }
  }
  if (!deps.alive(ticket.pid)) return true;
  if (ticket.started) {
    const now = deps.startedAt(ticket.pid);
    if (now !== undefined && now !== ticket.started) return true;
  }
  return false;
}

/** Removes the stale tickets and the temporary files of tickets that were never put in place; returns the tickets that are live. */
function sweep(dir, all, deps) {
  const live = all.filter(entry => {
    if (!isStale(entry, deps)) return true;
    rmSync(entry.file, { force: true });
    return false;
  });
  try {
    for (const name of readdirSync(dir)) {
      if (!name.startsWith('.tmp-')) continue;
      try { if (deps.now() - statSync(join(dir, name)).mtimeMs > TMP_GRACE_MS) rmSync(join(dir, name), { force: true }); } catch { /* gone */ }
    }
  } catch { /* no folder */ }
  return live;
}

/** Puts a ticket in place with the number above all it sees; resolves to `{ file }`. */
async function takeTicket(dir, deps, info) {
  for (;;) {
    const seq = (tickets(dir).at(-1)?.seq ?? 0) + 1;
    const nonce = randomBytes(6).toString('hex');
    const file = join(dir, `${String(seq).padStart(10, '0')}-${nonce}.json`);
    const tmp = join(dir, `.tmp-${deps.pid}-${nonce}`);
    writeFileSync(tmp, JSON.stringify({ ...info, pid: deps.pid, started: deps.startedAt(deps.pid), nonce, seq, at: new Date(deps.now()).toISOString() }));
    renameSync(tmp, file);
    if (!tickets(dir).some(entry => entry.file !== file && entry.seq >= seq)) return { file };
    rmSync(file, { force: true });
    await deps.sleep(Math.floor(Math.random() * 20));
  }
}

const describeTicket = (ticket, now) => {
  const since = ticket.at ? ` for ${Math.max(0, Math.round((now - Date.parse(ticket.at)) / 1000))} s` : '';
  return `pid ${ticket.pid ?? '?'}${since}${ticket.cwd ? ` in ${ticket.cwd}` : ''}${ticket.command ? ` (${ticket.command})` : ''}`;
};

/**
 * Waits for a place among `slots`, first come first served. Resolves to `release` (also run when the process exits); rejects when
 * `waitSeconds` run out (the ticket is withdrawn first), with who holds the places and who is ahead in the queue.
 * Options: dir, slots (0 or less: no limit), waitSeconds, cwd, command, what (a name for messages), noExitHook, deps (for tests).
 */
export async function acquire({ dir, slots, waitSeconds, cwd = process.cwd(), command = '', what = 'runs', noExitHook = false, deps: given = {} }) {
  const deps = { ...defaultDeps(), ...given };
  if (!(slots > 0)) return () => {};
  mkdirSync(dir, { recursive: true });
  const give = Number.isFinite(waitSeconds) && waitSeconds >= 0 ? waitSeconds : 0;
  const start = deps.now();
  const mine = await takeTicket(dir, deps, { cwd, command });
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    rmSync(mine.file, { force: true });
  };
  if (!noExitHook) process.once('exit', release);
  let told = Number.NEGATIVE_INFINITY;
  try {
    for (;;) {
      const live = sweep(dir, tickets(dir), deps);
      const position = live.findIndex(entry => entry.file === mine.file);
      if (position < 0) throw new Error(`the ticket of this ${what.replace(/s$/, '')} was removed from ${dir}`);
      if (position < slots) return release;
      const waited = deps.now() - start;
      const lines = live.slice(0, position).map((entry, i) => `  ${i < slots ? 'running' : `#${i - slots + 1} waiting`}: ${describeTicket(entry.ticket ?? {}, deps.now())}`).join('\n');
      if (waited >= give * 1000) {
        throw new Error(`${slots} ${what} are already going on this machine (the limit), and a place did not come free in ${give} s. You would be #${position - slots + 1} in the queue; ahead of you:\n${lines}`);
      }
      if (deps.now() - told >= TELL_EVERY_MS) {
        told = deps.now();
        deps.write(`[queue] ${slots} ${what} are already going on this machine; you are #${position - slots + 1} in the queue (waiting up to ${give} s). Ahead of you:\n${lines}\n`);
      }
      await deps.sleep(Math.min(POLL_MS, Math.max(0, give * 1000 - waited)));
    }
  } catch (error) {
    release();
    throw error;
  }
}

/** The live tickets now, in queue order (for a message or a status): `{ ...ticket, state: 'running' | 'waiting' }`. */
export function queue({ dir, slots, deps: given = {} }) {
  const deps = { ...defaultDeps(), ...given };
  return tickets(dir).filter(entry => entry.ticket && !isStale(entry, deps)).map((entry, i) => ({ ...entry.ticket, state: i < slots ? 'running' : 'waiting' }));
}
