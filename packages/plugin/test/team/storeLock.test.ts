// TeamStore.update reads, changes and writes a team under a lock file, so a second writer (another process or store instance) cannot
// read the same record and write it back over the first one's change: it waits its turn, or is told to try again. Nothing is lost silently.
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import type { Team } from '../../server/model';
import { TeamBusyError, TeamStore } from '../../server/team/store';

let root: string;
let child: ChildProcess | undefined;
const team: Team = { id: 't1', name: 'T1', workspaceId: 'w', directory: '/repo', serverId: 's', createdAt: 'now', members: [] };
const lockFile = () => join(root, 't1', 'update.lock');

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'agent-teams-lock-'));
  new TeamStore(root).save(team);
});
afterEach(() => {
  child?.kill();
  child = undefined;
  rmSync(root, { recursive: true, force: true });
});

const impatient = () => new TeamStore(root, undefined, { lockWaitMs: 40, sleep: () => undefined });

describe('TeamStore.update under the team lock', () => {
  test('takes the lock for the change and releases it after, also when the change throws', () => {
    const store = new TeamStore(root);
    store.update('t1', () => expect(existsSync(lockFile())).toBe(true));
    expect(existsSync(lockFile())).toBe(false);
    expect(() => store.update('t1', () => { throw new Error('nope'); })).toThrow('nope');
    expect(existsSync(lockFile())).toBe(false);
    expect(store.update('t1', t => { t.name = 'T2'; })!.name).toBe('T2');
  });

  test('an unknown team is not made a folder or a lock', () => {
    expect(new TeamStore(root).update('ghost', () => undefined)).toBeUndefined();
    expect(existsSync(join(root, 'ghost'))).toBe(false);
  });

  test('a change that updates the same team again does not wait for itself', () => {
    const store = new TeamStore(root);
    store.update('t1', () => { store.update('t1', t => { t.name = 'inner'; }); });
    expect(store.get('t1')!.name).toBe('T1');
  });

  test('a second store instance that updates while the first holds the lock is told to try again, and loses nothing of the first', () => {
    const first = new TeamStore(root);
    const second = impatient();
    let refused: unknown;
    first.update('t1', t => {
      t.name = 'from first';
      try { second.update('t1', c => { c.name = 'from second'; }); } catch (error) { refused = error; }
    });
    expect(refused).toBeInstanceOf(TeamBusyError);
    expect((refused as Error).message).toContain('nothing was changed. Try again.');
    expect(first.get('t1')!.name).toBe('from first');
    // The retry runs after the first is done, and reads what it wrote.
    second.update('t1', c => { c.name = `${c.name} + second`; });
    expect(second.get('t1')!.name).toBe('from first + second');
  });

  test('a lock held by another live process stops the update unchanged; once that process is gone the lock is taken over', async () => {
    child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' });
    await new Promise(resolve => child!.once('spawn', resolve));
    writeFileSync(lockFile(), JSON.stringify({ pid: child.pid, at: Date.now() }));
    const store = impatient();
    expect(() => store.update('t1', t => { t.name = 'lost?'; })).toThrow(TeamBusyError);
    expect(store.get('t1')!.name).toBe('T1');
    const gone = new Promise(resolve => child!.once('exit', resolve));
    child.kill();
    await gone;
    expect(store.update('t1', t => { t.name = 'after'; })!.name).toBe('after');
    expect(existsSync(lockFile())).toBe(false);
  });

  test('a lock older than 30 seconds is dead whatever its pid says', () => {
    writeFileSync(lockFile(), JSON.stringify({ pid: process.pid, at: Date.now() - 60_000 }));
    expect(impatient().update('t1', t => { t.name = 'taken over'; })!.name).toBe('taken over');
  });

  test('it waits for a lock that is released while it waits', () => {
    writeFileSync(lockFile(), JSON.stringify({ pid: process.pid, at: Date.now() }));
    let sleeps = 0;
    const store = new TeamStore(root, undefined, { lockWaitMs: 1000, sleep: () => { if (++sleeps === 3) rmSync(lockFile()); } });
    expect(store.update('t1', t => { t.name = 'got in'; })!.name).toBe('got in');
    expect(sleeps).toBe(3);
  });
});
