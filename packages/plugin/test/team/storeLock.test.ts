// TeamStore.update reads, changes and writes a team under a lock file, so a second writer (another process or store instance) cannot
// read the same record and write it back over the first one's change: it waits its turn, or is told to try again. Nothing is lost silently.
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import type { Team } from '../../server/model';
import { writeTeam } from '../../server/adopt/adopt';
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

  test('a change that updates the same team again changes the same team: the inner change is written with the outer one, not lost', () => {
    const store = new TeamStore(root);
    store.update('t1', t => { t.name = 'outer'; store.update('t1', inner => { inner.description = 'inner'; inner.name += '+'; }); });
    expect(store.get('t1')).toMatchObject({ name: 'outer+', description: 'inner' });
    expect(existsSync(lockFile())).toBe(false);
  });

  test('inside an update, saving another copy of the same team is refused, saving the update\'s own team is a no-op', () => {
    const store = new TeamStore(root);
    expect(() => store.update('t1', () => store.save({ ...team, name: 'copy' }))).toThrow('do not save another copy');
    store.update('t1', t => { t.name = 'own'; store.save(t); });
    expect(store.get('t1')!.name).toBe('own');
    expect(() => store.update('t1', () => store.upsert('t1', c => c!))).toThrow('use the update\'s own team');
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

  test('a second store instance updating a team that the first keeps changing reads the current record each time', () => {
    const first = new TeamStore(root);
    const second = new TeamStore(root);
    first.update('t1', t => { t.description = 'one'; });
    second.update('t1', t => { t.name = `${t.name}/${t.description}`; });
    first.update('t1', t => { t.description += ' two'; });
    expect(second.get('t1')).toMatchObject({ name: 'T1/one', description: 'one two' });
  });
});

/** A lock held by a live process other than this one: every writer must stop at it. */
describe('every writer of a team takes the lock', () => {
  const hold = () => writeFileSync(lockFile(), JSON.stringify({ pid: process.ppid, at: Date.now() }));
  const unchanged = () => expect(new TeamStore(root).get('t1')).toEqual(team);

  test('save', () => {
    hold();
    expect(() => impatient().save({ ...team, name: 'saved' })).toThrow(TeamBusyError);
    unchanged();
  });

  test('update', () => {
    hold();
    expect(() => impatient().update('t1', t => { t.name = 'updated'; })).toThrow(TeamBusyError);
    unchanged();
  });

  test('upsert, for an existing team and for a new one', () => {
    hold();
    expect(() => impatient().upsert('t1', c => ({ ...c!, name: 'upserted' }))).toThrow(TeamBusyError);
    unchanged();
  });

  test('upsert builds from the current record, and saves a team that is new', () => {
    const store = new TeamStore(root);
    new TeamStore(root).update('t1', t => { t.description = 'written meanwhile'; });
    expect(store.upsert('t1', c => ({ ...c!, name: 'built' }))).toMatchObject({ name: 'built', description: 'written meanwhile' });
    expect(() => store.upsert('t1', () => ({ ...team, id: 't2' }))).toThrow('built the team t2');
    expect(store.upsert('t3', c => c ?? { ...team, id: 't3' }).id).toBe('t3');
    expect(existsSync(join(root, 't3', 'update.lock'))).toBe(false);
  });

  test('writeTeam (team adopt and attach): stops at the lock, and keeps what was written since the record it was given was read', () => {
    const request = { sessionId: 'ses_1', directory: '/repo', name: 'Adopted' } as never;
    const agent = { id: 'ag_1', workspaceId: 'w' } as never;
    const previous = new TeamStore(root).get('t1')!;
    new TeamStore(root).update('t1', t => { t.description = 'written after previous was read'; });
    hold();
    expect(() => writeTeam({ store: impatient() }, { teamId: 't1', request, agent, serverId: 's', boundarySeq: 0, previous })).toThrow(TeamBusyError);
    expect(new TeamStore(root).get('t1')!.name).toBe('T1');
    rmSync(lockFile());
    writeTeam({ store: new TeamStore(root) }, { teamId: 't1', request, agent, serverId: 's', boundarySeq: 0, previous });
    expect(new TeamStore(root).get('t1')).toMatchObject({ name: 'Adopted', description: 'written after previous was read', orchestrator: { agentId: 'ag_1' } });
  });

  test('the attach rollback (a save of the copy taken before) stops at the lock too', () => {
    hold();
    expect(() => impatient().save(structuredClone(team))).toThrow(TeamBusyError);
  });
});
