// The adoption that finishes without a second message from the user: run 1 starts a helper, which waits for the session to move
// into the team's folder, runs run 2 and activates the orchestrator.
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { adoptTeam } from '../../server/adopt/adopt';
import { describeAdopt, runAdopt } from '../../server/adopt/command';
import { teamIdForSession } from '../../server/adopt/ids';
import { acquireLock, lockHeld } from '../../server/adopt/lock';
import { proceed, type ProceedOptions } from '../../server/adopt/proceed';
import { parseSessionExport, type SessionInfo } from '../../server/adopt/session';
import { readRequest, teamOf } from '../../server/adopt/state';
import { projectDir } from '../../server/shared';
import { TeamStore } from '../../server/team/store';
import { FlowPaseo } from '../helpers/adoptFake';

const SES = 'ses_d842d08eaffeaYOKodiI8OaFPf';
const ID = teamIdForSession(SES);

let root: string;
let env: NodeJS.ProcessEnv;
let store: TeamStore;
let project: string;
let log: string[];
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'agent-teams-proceed-')));
  env = { AGENT_TEAMS_HOME: join(root, 'home') };
  store = new TeamStore(join(env.AGENT_TEAMS_HOME!, 'teams'));
  project = projectDir(ID, env);
  log = [];
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

/** Run 1, as the user's session does it: the session is elsewhere, the request is saved. */
async function runOne(task = 'build the thing') {
  const paseo = new FlowPaseo();
  const out = await adoptTeam({ readSession: async id => ({ id, directory: join(root, 'elsewhere') }), connect: async () => paseo, store, scheduleActivation: () => {} }, { sessionId: SES, env, task });
  expect(out.status).toBe('move-needed');
}

/** The session as `session export` shows it over time: one entry per read, the last one repeats. */
const reads = (...seen: Array<Partial<SessionInfo>>) => {
  let n = 0;
  return async (id: string): Promise<SessionInfo> => ({ id, directory: join(root, 'elsewhere'), ...seen[Math.min(n++, seen.length - 1)] });
};

const options = (paseo: FlowPaseo, readSession: ProceedOptions['readSession'], extra: Partial<ProceedOptions> = {}): ProceedOptions => ({
  store, readSession, connect: async () => paseo, teamId: ID, env, log: m => log.push(m), sleep: async () => {}, pollMs: 1, timeoutMs: 50, now: () => new Date('2026-12-16T00:00:00Z'),
  activateTiming: { pollMs: 1, timeoutMs: 50 }, ...extra,
});

describe('the helper', () => {
  test('waits for the move, imports the session, reloads it and sends the request, with no message from the user', async () => {
    await runOne();
    const paseo = new FlowPaseo();
    const result = await proceed(options(paseo, reads({}, {}, { directory: project }, { directory: project })));
    expect(result).toBe('adopted');
    expect(teamOf(store, ID)?.orchestrator).toMatchObject({ sessionId: SES, agentId: 'ag_1' });
    expect(paseo.calls).toContain('import');
    expect(paseo.calls.filter(c => c.startsWith('reload'))).toHaveLength(1);
    expect(paseo.calls.filter(c => c.startsWith('send ag_1'))).toHaveLength(1);
    expect(paseo.calls.find(c => c.startsWith('send'))).toContain('build the thing');
    expect(readRequest(store, ID)?.promptSentAt).toBeTruthy();
    expect(existsSync(join(store.folder(ID), 'helper.lock'))).toBe(false);
  });

  test('a folder that changed while the session still runs a turn is not imported until the turn is over', async () => {
    await runOne();
    const paseo = new FlowPaseo();
    let calls = 0;
    const busy = async (id: string): Promise<SessionInfo> => {
      calls++;
      if (calls >= 3) expect(paseo.calls).toEqual([]);
      return { id, directory: project, idle: calls >= 4 };
    };
    expect(await proceed(options(paseo, busy))).toBe('adopted');
    expect(calls).toBeGreaterThanOrEqual(4);
  });

  test('a session that never moves is given up on with a line in the log, and nothing is imported', async () => {
    await runOne();
    const paseo = new FlowPaseo();
    expect(await proceed(options(paseo, reads({}), { timeoutMs: 5 }))).toBe('timeout');
    expect(log.join('\n')).toMatch(/did not move/);
    expect(paseo.mutations).toEqual([]);
    expect(existsSync(join(store.folder(ID), 'helper.lock'))).toBe(false);
  });

  test('an export that fails now and then is not fatal', async () => {
    await runOne();
    const paseo = new FlowPaseo();
    let n = 0;
    const flaky = async (id: string): Promise<SessionInfo> => { if (n++ < 2) throw new Error('opencode is busy'); return { id, directory: project }; };
    expect(await proceed(options(paseo, flaky))).toBe('adopted');
    expect(log.filter(l => /could not read the session/.test(l))).toHaveLength(1);
  });

  test('without a request there is nothing to continue', async () => {
    expect(await proceed(options(new FlowPaseo(), reads({})))).toBe('no-request');
  });

  test('a second helper for the team does nothing while the first runs; a dead one\'s lock is taken over', async () => {
    await runOne();
    const folder = store.folder(ID);
    const held = acquireLock(folder)!;
    expect(lockHeld(folder)).toBe(true);
    const paseo = new FlowPaseo();
    expect(await proceed(options(paseo, reads({ directory: project })))).toBe('busy');
    expect(paseo.mutations).toEqual([]);
    expect(lockHeld(folder)).toBe(true);
    held.release();
    expect(lockHeld(folder)).toBe(false);

    writeFileSync(join(folder, 'helper.lock'), JSON.stringify({ pid: 2 ** 22 - 1, at: Date.now() }));
    expect(lockHeld(folder)).toBe(false);
    expect(await proceed(options(paseo, reads({ directory: project })))).toBe('adopted');
  });

  test('an old lock is stale even if its pid is alive (pids are reused)', async () => {
    mkdirSync(store.folder(ID), { recursive: true });
    writeFileSync(join(store.folder(ID), 'helper.lock'), JSON.stringify({ pid: process.pid, at: Date.now() - 31 * 60_000 }));
    expect(lockHeld(store.folder(ID))).toBe(false);
    expect(acquireLock(store.folder(ID))).toBeDefined();
  });

  test('the same adoption finished by hand first is not done twice: the helper finds it adopted and sends no second request', async () => {
    await runOne();
    const paseo = new FlowPaseo();
    await proceed(options(paseo, reads({ directory: project })));
    paseo.calls.length = 0;
    expect(await proceed(options(paseo, reads({ directory: project })))).toBe('already-adopted');
    expect(paseo.calls.filter(c => c.startsWith('send'))).toEqual([]);
    expect(paseo.calls).not.toContain('import');
  });
});

describe('what the session is told, and `team adopt` while the helper runs', () => {
  const outcome = { status: 'move-needed', teamId: ID, directory: '/x/y' } as const;

  test('with the helper there is no "run adopt again in your next turn": the team continues by itself, with a way out', () => {
    const text = describeAdopt(outcome, { helper: true });
    expect(text).toContain('session.move');
    expect(text).toMatch(/continues by itself/);
    expect(text).toMatch(/say continue/);
    expect(text).not.toMatch(/In your next turn run/);
  });

  test('without the helper (no bundle) it still says to run adopt again, and no longer claims it will continue', () => {
    const text = describeAdopt(outcome);
    expect(text).toMatch(/run `agent-teams team adopt` again/);
    expect(text).not.toMatch(/continues by itself/);
  });

  test('a manual run while the helper holds the lock changes nothing and says so', async () => {
    mkdirSync(store.folder(ID), { recursive: true });
    const held = acquireLock(store.folder(ID))!;
    try {
      const result = await runAdopt({ session: SES }, { env, cwd: root, url: 'ws://127.0.0.1:1/ws', bundle: '/nonexistent/bundle.mjs' });
      expect(result.code).toBe(3);
      expect(result.out).toMatch(/already continuing/);
    } finally {
      held.release();
    }
  });
});

describe('session export', () => {
  const exported = (time: Record<string, number> | undefined) => JSON.stringify({ info: { id: SES, location: { directory: '/a' }, ...(time ? { time } : {}) } });

  test('idle is read from the last busy and idle times, and absent when export does not say', () => {
    expect(parseSessionExport(exported({ created: 1, busy: 5, idle: 4 }), SES).idle).toBe(false);
    expect(parseSessionExport(exported({ created: 1, busy: 5, idle: 6 }), SES).idle).toBe(true);
    expect(parseSessionExport(exported({ created: 1, idle: 6 }), SES).idle).toBe(true);
    expect(parseSessionExport(exported({ created: 1 }), SES)).not.toHaveProperty('idle');
    expect(parseSessionExport(exported(undefined), SES)).not.toHaveProperty('idle');
  });
});
