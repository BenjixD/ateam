// The cost of the Paseo dot: one `paseo ls` for all TUIs, shared in a file, instead of an `inspect` per TUI every 20 s.
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { TeamRef } from '../src/locate';
import { agentsFile, FOCUS_TTL_MS, judgeListed, parseAgentList, PASEO_POLL_MS, PaseoMonitor, probe, readAgents, readLocalAgent, SHARED_TTL_MS, TOOLS_FILE, type Ran, type Run } from '../src/paseo';

const AGENT = 'b48fcb12-9002-438a-9325-0c51734e9cd6';
const OTHER = '00710738-aaaa-bbbb-cccc-000000000000';
const SESSION = 'ses_d8087a0aeffeF7R9plmHWOF0SV';
const done = (stdout = '', over: Partial<Ran> = {}): Ran => ({ code: 0, stdout, stderr: '', ...over });
const list = (...agents: Array<[string, string, boolean?]>) => done(JSON.stringify(agents.map(([id, status, archived]) => ({ id, status, archivedAt: archived ? '2026-12-18T00:00:00Z' : null }))));

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'paseo-dot-'));
const teamAt = (folder: string, agent = AGENT): TeamRef => ({ id: 't', name: 'T', folder, directory: '/x', orchestratorSessionId: SESSION, orchestratorAgentId: agent });

/** A clock the tests move, and a `paseo` that counts what it was asked. */
function world(answer: () => Ran = () => list([AGENT, 'idle'], [OTHER, 'closed', true])) {
  let now = 1_000_000;
  const calls: string[] = [];
  const run: Run = async (_file, args) => { calls.push(args.join(' ')); return answer(); };
  const shared = (dir: string, ttlMs = SHARED_TTL_MS) => ({ file: path.join(dir, 'paseo-agents.json'), ttlMs, now: () => now, sleep: async () => { now += 250; } });
  return { calls, run, shared, advance: (ms: number) => (now += ms), now: () => now };
}

describe('the shared list of agents', () => {
  it('reads id, status and archived from `paseo ls -a -g --json`; anything that is not a list is not one', () => {
    expect(parseAgentList(list([AGENT, 'idle'], [OTHER, 'closed', true]).stdout)).toEqual({ [AGENT]: { status: 'idle', archived: false }, [OTHER]: { status: 'closed', archived: true } });
    expect(parseAgentList('{"agents":[]}')).toBeUndefined();
    expect(parseAgentList('not json')).toBeUndefined();
  });

  it('judges one agent from the list: green, archived, closed, missing, and a list that failed', () => {
    const read = { at: 1, agents: { [AGENT]: { status: 'idle', archived: false }, a: { status: 'closed', archived: false }, b: { status: 'idle', archived: true } } };
    expect(judgeListed(read, AGENT, undefined)).toMatchObject({ ok: true, label: 'connected' });
    expect(judgeListed(read, 'a', undefined)).toMatchObject({ ok: false, label: 'closed' });
    expect(judgeListed(read, 'b', undefined)).toMatchObject({ ok: false, label: 'archived' });
    expect(judgeListed(read, 'zzz', undefined)).toMatchObject({ ok: false, label: 'not found' });
    expect(judgeListed(read, AGENT, { agentId: AGENT, tools: ['task_wait'] })).toMatchObject({ ok: false, label: 'no tools' });
    expect(judgeListed({ at: 1, error: { label: 'unreachable', detail: 'down' } }, AGENT, undefined)).toMatchObject({ ok: false, label: 'unreachable', detail: 'down' });
  });

  it('one spawn serves every reader while the file is fresh; an older file is asked again, once', async () => {
    const w = world();
    const dir = tmp();
    for (let i = 0; i < 5; i++) expect((await readAgents(w.run, 'paseo', w.shared(dir)))?.agents?.[AGENT]).toMatchObject({ status: 'idle' });
    expect(w.calls).toEqual(['ls -a -g --json']);
    w.advance(SHARED_TTL_MS + 1);
    await readAgents(w.run, 'paseo', w.shared(dir));
    await readAgents(w.run, 'paseo', w.shared(dir));
    expect(w.calls).toHaveLength(2);
  });

  it('a shorter ttl (the focus) or none (after a reconnect) asks again; the answer is written for the others', async () => {
    const w = world();
    const dir = tmp();
    await readAgents(w.run, 'paseo', w.shared(dir));
    w.advance(FOCUS_TTL_MS - 1);
    await readAgents(w.run, 'paseo', w.shared(dir, FOCUS_TTL_MS));
    expect(w.calls).toHaveLength(1);
    w.advance(2);
    await readAgents(w.run, 'paseo', w.shared(dir, FOCUS_TTL_MS));
    expect(w.calls).toHaveLength(2);
    await readAgents(w.run, 'paseo', w.shared(dir, 0));
    expect(w.calls).toHaveLength(3);
    await readAgents(w.run, 'paseo', w.shared(dir));
    expect(w.calls).toHaveLength(3);
  });

  it('a daemon that is down is asked once, not by every TUI: the failure is shared too', async () => {
    const w = world(() => done('', { code: null, error: 'timed out' }));
    const dir = tmp();
    const reads = await Promise.all([1, 2, 3].map(() => readAgents(w.run, 'paseo', w.shared(dir))));
    expect(w.calls).toHaveLength(1);
    for (const read of reads) expect(read?.error).toMatchObject({ label: 'unreachable' });
    const nonzero = world(() => done('', { code: 1, stderr: 'Cannot connect to daemon\n' }));
    expect((await readAgents(nonzero.run, 'paseo', nonzero.shared(tmp())))?.error).toMatchObject({ label: 'unreachable', detail: 'Cannot connect to daemon' });
  });

  it('TUIs that start together (the file is empty): one asks, the others wait for the file', async () => {
    const w = world();
    const dir = tmp();
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const slow: Run = async (file, args, ms) => { await gate; return w.run(file, args, ms); };
    const reads = [1, 2, 3, 4].map(() => readAgents(slow, 'paseo', { ...w.shared(dir), sleep: async () => { await new Promise(resolve => setTimeout(resolve, 5)); } }));
    await new Promise(resolve => setTimeout(resolve, 30));
    release();
    for (const read of await Promise.all(reads)) expect(read?.agents?.[AGENT]).toBeDefined();
    expect(w.calls).toHaveLength(1);
    expect(fs.existsSync(path.join(dir, 'paseo-agents.json.lock'))).toBe(false);
  });

  it('a lock that was left behind (a TUI that died) is taken over after a while', async () => {
    const w = world();
    const dir = tmp();
    const lock = path.join(dir, 'paseo-agents.json.lock');
    fs.writeFileSync(lock, '1');
    const old = new Date(w.now() - 60_000);
    fs.utimesSync(lock, old, old);
    expect((await readAgents(w.run, 'paseo', w.shared(dir)))?.agents).toBeDefined();
    expect(w.calls).toHaveLength(1);
  });

  it('a paseo that does not list that way: undefined, and the probe asks `agent inspect` instead', async () => {
    const calls: string[] = [];
    const run: Run = async (_f, args) => { calls.push(args.join(' ')); return args[0] === 'ls' ? done('"nope"') : done(JSON.stringify({ Status: 'idle', Archived: false })); };
    const w = world();
    const state = await probe(teamAt(tmp()), run, 'paseo', w.shared(tmp()));
    expect(state).toMatchObject({ ok: true, label: 'connected' });
    expect(calls).toEqual(['ls -a -g --json', `agent inspect ${AGENT} --json`]);
  });

  it('the probe reads its own agent from the shared list, and an agent the list lacks is "not found"', async () => {
    const w = world();
    const dir = tmp();
    expect(await probe(teamAt(tmp()), w.run, 'paseo', w.shared(dir))).toMatchObject({ ok: true });
    expect(await probe(teamAt(tmp(), 'gone'), w.run, 'paseo', w.shared(dir))).toMatchObject({ ok: false, label: 'not found' });
    expect(await probe(teamAt(tmp(), OTHER), w.run, 'paseo', w.shared(dir))).toMatchObject({ ok: false, label: 'archived' });
    expect(w.calls).toHaveLength(1);
  });

  it('the shared file sits in the agent-teams home, beside the teams folder', () => {
    expect(agentsFile('/home/u/.agent-teams/teams')).toBe('/home/u/.agent-teams/paseo-agents.json');
  });
});

describe('the monitor with the shared list', () => {
  it('four monitors (four TUIs) cost one `paseo ls`, and none runs `agent inspect`', async () => {
    const w = world();
    const file = path.join(tmp(), 'paseo-agents.json');
    const monitors = [1, 2, 3, 4].map(() => new PaseoMonitor({ run: w.run, sharedFile: file, background: false }));
    const stops = monitors.map(m => m.watch(SESSION, teamAt(tmp())));
    await Promise.all(monitors.map(m => m.check(SESSION)));
    expect(w.calls.filter(c => c.startsWith('ls'))).toHaveLength(1);
    expect(w.calls.some(c => c.startsWith('agent'))).toBe(false);
    for (const m of monitors) expect(m.get(SESSION).state).toMatchObject({ ok: true, label: 'connected' });
    stops.forEach(stop => stop());
  });

  it('the poll is every 30 s (the agreed limit), and the focus refreshes unless the answer is a few seconds old', async () => {
    expect(PASEO_POLL_MS).toBe(30_000);
    expect(SHARED_TTL_MS).toBeLessThan(PASEO_POLL_MS);
    const w = world();
    const monitor = new PaseoMonitor({ run: w.run, sharedFile: path.join(tmp(), 'paseo-agents.json'), background: false });
    monitor.watch(SESSION, teamAt(tmp()));
    await new Promise(resolve => setTimeout(resolve, 30));
    expect(w.calls).toHaveLength(1);
    monitor.refreshNow();
    await new Promise(resolve => setTimeout(resolve, 30));
    expect(w.calls).toHaveLength(1);
    await monitor.check(SESSION, 0);
    expect(w.calls).toHaveLength(2);
  });

  it('the dot turns red when the shared list says the orchestrator is closed, and green again after a reconnect (asked fresh)', async () => {
    let status = 'closed';
    const calls: string[] = [];
    const run: Run = async (_f, args) => {
      calls.push(args.join(' '));
      if (args[0] === 'ls') return list([AGENT, status]);
      status = 'idle';
      return done('{"ok":true}');
    };
    const monitor = new PaseoMonitor({ run, sharedFile: path.join(tmp(), 'paseo-agents.json'), background: false });
    monitor.watch(SESSION, teamAt(tmp()));
    await monitor.check(SESSION);
    expect(monitor.get(SESSION).state).toMatchObject({ ok: false, label: 'closed' });
    const result = await monitor.reconnect(SESSION, async () => true, async () => true);
    expect(result?.ok).toBe(true);
    expect(monitor.get(SESSION).state).toMatchObject({ ok: true, label: 'connected' });
  });

  it('a tools record without task_send is still red, from the list too', async () => {
    const w = world();
    const folder = tmp();
    fs.writeFileSync(path.join(folder, TOOLS_FILE), JSON.stringify({ agentId: AGENT, tools: ['task_wait'] }));
    expect(await probe(teamAt(folder), w.run, 'paseo', w.shared(tmp()))).toMatchObject({ ok: false, label: 'no tools' });
  });
});

describe('the daemon\'s own record of the agent: no process spawned at all', () => {
  /** A Paseo home as the daemon keeps it: a pid file and `agents/<folder>/<id>.json`. */
  function home(record: Record<string, unknown> | undefined, pid: number | null = process.pid) {
    const dir = tmp();
    if (pid !== null) fs.writeFileSync(path.join(dir, 'paseo.pid'), JSON.stringify({ pid }));
    if (record) {
      fs.mkdirSync(path.join(dir, 'agents', 'Users-x-project'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'agents', 'Users-x-project', `${AGENT}.json`), JSON.stringify({ id: AGENT, ...record }));
    }
    return dir;
  }
  const never = (calls: string[]): Run => async (_f, args) => { calls.push(args.join(' ')); return list([AGENT, 'closed']); };

  it('reads the status and archived of the agent while the daemon\'s pid is alive', () => {
    expect(readLocalAgent(home({ lastStatus: 'running', archivedAt: null }), AGENT)).toEqual({ status: 'running', archived: false });
    expect(readLocalAgent(home({ lastStatus: 'closed', archivedAt: '2026-12-18T00:00:00Z' }), AGENT)).toEqual({ status: 'closed', archived: true });
  });

  it('anything unexpected is unknown, and the `ls` decides: no pid file, a dead daemon, no record, a record of another agent, a record without a status', () => {
    expect(readLocalAgent(home({ lastStatus: 'idle' }, null), AGENT)).toBeUndefined();
    expect(readLocalAgent(home({ lastStatus: 'idle' }, 2 ** 22 + 12345), AGENT)).toBeUndefined();
    expect(readLocalAgent(home(undefined), AGENT)).toBeUndefined();
    expect(readLocalAgent(home({ lastStatus: 'idle' }), OTHER)).toBeUndefined();
    expect(readLocalAgent(home({ id: OTHER, lastStatus: 'idle' }), AGENT)).toBeUndefined();
    expect(readLocalAgent(home({}), AGENT)).toBeUndefined();
  });

  it('the probe spawns nothing when the record is there: green, red for closed, red for archived', async () => {
    const calls: string[] = [];
    const w = world();
    const shared = (dir: string, ttlMs = SHARED_TTL_MS) => ({ ...w.shared(tmp(), ttlMs), local: dir });
    expect(await probe(teamAt(tmp()), never(calls), 'paseo', shared(home({ lastStatus: 'idle' })))).toMatchObject({ ok: true, label: 'connected' });
    expect(await probe(teamAt(tmp()), never(calls), 'paseo', shared(home({ lastStatus: 'closed' })))).toMatchObject({ ok: false, label: 'closed' });
    expect(await probe(teamAt(tmp()), never(calls), 'paseo', shared(home({ lastStatus: 'idle', archivedAt: 'x' })))).toMatchObject({ ok: false, label: 'archived' });
    expect(calls).toEqual([]);
  });

  it('a dead daemon falls through to `paseo ls` (which says unreachable), and so does a probe that must be fresh (after a reconnect)', async () => {
    const calls: string[] = [];
    const w = world();
    const shared = (dir: string, ttlMs = SHARED_TTL_MS) => ({ ...w.shared(tmp(), ttlMs), local: dir });
    await probe(teamAt(tmp()), never(calls), 'paseo', shared(home({ lastStatus: 'idle' }, 2 ** 22 + 12345)));
    expect(calls).toEqual(['ls -a -g --json']);
    calls.length = 0;
    expect(await probe(teamAt(tmp()), never(calls), 'paseo', shared(home({ lastStatus: 'idle' }), 0))).toMatchObject({ ok: false, label: 'closed' });
    expect(calls).toEqual(['ls -a -g --json']);
  });

  it('four monitors with the daemon\'s record: no `paseo` runs at all', async () => {
    const calls: string[] = [];
    const dir = home({ lastStatus: 'idle' });
    const monitors = [1, 2, 3, 4].map(() => new PaseoMonitor({ run: never(calls), sharedFile: path.join(tmp(), 'paseo-agents.json'), localHome: dir, background: false }));
    monitors.forEach(m => m.watch(SESSION, teamAt(tmp())));
    await Promise.all(monitors.map(m => m.check(SESSION)));
    expect(calls).toEqual([]);
    for (const m of monitors) expect(m.get(SESSION).state).toMatchObject({ ok: true, label: 'connected' });
  });
});
