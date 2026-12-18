import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Core, DEFAULT_GH_INTERVAL_MS, MIN_GH_INTERVAL_MS, type PollCache } from '../src/core';
import type { GhRunner } from '../src/github';
import { member, NOW, rawSnapshot, tmpTeams } from './fixtures';

const MIN = 60_000;
const ghAnswer = (numbers: number[]) =>
  JSON.stringify({
    data: {
      repository: Object.fromEntries(numbers.map(n => [`pr${n}`, { number: n, state: 'OPEN', isDraft: false, mergeable: 'MERGEABLE', reviewDecision: null, title: `PR ${n}`, commits: { nodes: [] } }])),
    },
  });

function setup(options: { ghIntervalMs?: number; cache?: { load(id: string): PollCache | undefined; save(id: string, c: PollCache): void }; snapshot?: unknown } = {}) {
  const teams = tmpTeams('ses_orch');
  teams.write(options.snapshot ?? rawSnapshot());
  let now = NOW;
  const calls: string[][] = [];
  const runGh: GhRunner = async args => {
    calls.push(args);
    return ghAnswer([46, 47, 99]);
  };
  const core = new Core({ teamsDir: teams.teamsDir, ghIntervalMs: options.ghIntervalMs, runGh, now: () => now, cache: options.cache, background: false });
  core.start();
  return { core, teams, calls, advance: (ms: number) => (now += ms) };
}

const settle = () => vi.waitFor(() => undefined, { timeout: 50 }).catch(() => undefined).then(() => new Promise(resolve => setTimeout(resolve, 20)));

let cores: Core[] = [];
afterEach(() => {
  cores.forEach(core => core.stop());
  cores = [];
});
const track = <T extends { core: Core }>(value: T): T => (cores.push(value.core), value);

describe('a session that is not a team orchestrator', () => {
  it('has no view, follows nothing and never calls gh', async () => {
    const { core, calls } = track(setup());
    expect(core.view('ses_other')).toBeUndefined();
    core.attach('ses_other')();
    core.tick();
    await settle();
    expect(calls).toHaveLength(0);
  });
});

describe('the team session', () => {
  it('shows the snapshot and polls GitHub once for the repo', async () => {
    const { core, calls } = track(setup());
    core.attach('ses_orch');
    await vi.waitFor(() => expect(core.view('ses_orch')?.prsFetchedAt).toBeDefined());
    expect(calls).toHaveLength(1);
    const view = core.view('ses_orch')!;
    expect(view.snapshot.ok && view.snapshot.snapshot.members).toHaveLength(3);
    expect(Object.keys(view.prs).sort()).toEqual(['https://github.com/o/r/pull/46', 'https://github.com/o/r/pull/47']);
  });

  it('says missing, then unsupported, for a snapshot that is not there or not understood', () => {
    const teams = tmpTeams('ses_orch');
    const core = new Core({ teamsDir: teams.teamsDir, runGh: async () => '{}', background: false });
    cores.push(core);
    core.start();
    core.attach('ses_orch');
    expect(core.view('ses_orch')?.snapshot).toMatchObject({ ok: false, reason: 'missing' });
    teams.write({ schema: 7 });
    core.tick();
    expect(core.view('ses_orch')?.snapshot).toMatchObject({ ok: false, reason: 'unsupported' });
  });

  it('follows a changed snapshot file', () => {
    const { core, teams } = track(setup());
    core.attach('ses_orch');
    teams.write(rawSnapshot({ members: [member('only', { agent: 'running' })] }));
    core.tick();
    const view = core.view('ses_orch')!;
    expect(view.snapshot.ok && view.snapshot.snapshot.members.map(m => m.label)).toEqual(['only']);
  });
});

describe('the GitHub poll cadence', () => {
  it('is 30 minutes by default', () => {
    expect(DEFAULT_GH_INTERVAL_MS).toBe(30 * MIN);
  });

  it('polls once however often the snapshot changes or the tick runs inside the interval', async () => {
    const { core, teams, calls, advance } = track(setup());
    core.attach('ses_orch');
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    for (let minute = 1; minute <= 29; minute++) {
      advance(MIN);
      teams.write(rawSnapshot({ cost: { members: [], totalUsd: minute, budget: { usd: 100, goal: 'G1' } } }));
      core.tick();
    }
    await settle();
    expect(calls).toHaveLength(1);
    advance(MIN + 1);
    core.tick();
    await vi.waitFor(() => expect(calls).toHaveLength(2));
  });

  it('has a floor: a tiny or invalid interval is raised or ignored', async () => {
    const { core, calls, advance } = track(setup({ ghIntervalMs: 600 }));
    core.attach('ses_orch');
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    advance(MIN_GH_INTERVAL_MS - 1000);
    core.tick();
    await settle();
    expect(calls).toHaveLength(1);
    advance(1000);
    core.tick();
    await vi.waitFor(() => expect(calls).toHaveLength(2));
    for (const bad of [NaN, -5, 0, Infinity]) expect(setup({ ghIntervalMs: bad }).core['ghIntervalMs']).toBe(DEFAULT_GH_INTERVAL_MS);
  });

  it('is configurable', async () => {
    const { core, calls, advance } = track(setup({ ghIntervalMs: 5 * MIN }));
    core.attach('ses_orch');
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    advance(4 * MIN);
    core.tick();
    await settle();
    expect(calls).toHaveLength(1);
    advance(MIN);
    core.tick();
    await vi.waitFor(() => expect(calls).toHaveLength(2));
  });

  it('is not repeated by a restart inside the interval (the poll is cached)', async () => {
    const saved: Record<string, PollCache> = {};
    const cache = { load: (id: string) => saved[id], save: (id: string, value: PollCache) => void (saved[id] = value) };
    const first = track(setup({ cache }));
    first.core.attach('ses_orch');
    await vi.waitFor(() => expect(saved.t1).toBeDefined());
    const second = track(setup({ cache }));
    second.advance(10 * MIN);
    second.core.attach('ses_orch');
    second.core.tick();
    await settle();
    expect(second.calls).toHaveLength(0);
    expect(Object.keys(second.core.view('ses_orch')!.prs)).toHaveLength(2);
  });

  it('polls nothing when no PR is tracked', async () => {
    const { core, calls } = track(setup({ snapshot: rawSnapshot({ trackedPRs: [] }) }));
    core.attach('ses_orch');
    core.tick();
    await settle();
    expect(calls).toHaveLength(0);
  });

  it('refresh polls now, inside the interval', async () => {
    const { core, calls } = track(setup());
    core.attach('ses_orch');
    await vi.waitFor(() => expect(core.view('ses_orch')?.prsFetchedAt).toBeDefined());
    await core.refresh('ses_orch');
    expect(calls).toHaveLength(2);
  });

  it('makes no GitHub call while nothing is attached (a render alone never polls)', async () => {
    const { core, calls } = track(setup());
    core.view('ses_orch');
    core.tick();
    await settle();
    expect(calls).toHaveLength(0);
  });

  it('keeps what it knew and says so when gh fails, and does not retry before the interval', async () => {
    const teams = tmpTeams('ses_orch');
    teams.write(rawSnapshot());
    let fail = false;
    let now = NOW;
    let n = 0;
    const core = new Core({ teamsDir: teams.teamsDir, now: () => now, background: false, runGh: async () => { n++; if (fail) throw new Error('rate limited'); return ghAnswer([46, 47]); } });
    cores.push(core);
    core.start();
    core.attach('ses_orch');
    await vi.waitFor(() => expect(core.view('ses_orch')?.prsFetchedAt).toBeDefined());
    fail = true;
    now += 31 * MIN;
    core.tick();
    await vi.waitFor(() => expect(core.view('ses_orch')?.prsError).toContain('rate limited'));
    expect(Object.keys(core.view('ses_orch')!.prs)).toHaveLength(2);
    now += MIN;
    core.tick();
    await settle();
    expect(n).toBe(2);
  });
});

describe('a team that ended', () => {
  it('has no sidebar: a session that only an ended team names is not an orchestrator session', () => {
    const teams = tmpTeams('ses_orch');
    const file = path.join(teams.folder, 'team.json');
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    const core = new Core({ teamsDir: teams.teamsDir });
    cores.push(core);
    core.start();
    expect(core.teamFor('ses_orch')?.id).toBe(raw.id);
    fs.writeFileSync(file, JSON.stringify({ ...raw, endedAt: '2026-12-18T16:10:00Z' }));
    core.rescan();
    expect(core.teamFor('ses_orch')).toBeUndefined();
  });
});

describe('the teams folder watcher', () => {
  it('rescans when a team.json changes or a team appears, not when a team writes its tasks, events and metrics', async () => {
    const teams = tmpTeams('ses_orch');
    const core = new Core({ teamsDir: teams.teamsDir });
    cores.push(core);
    core.start();
    // FSEvents reports what happened just before the watch began (the fixture's own files): let that pass first
    await new Promise(resolve => setTimeout(resolve, 900));
    const rescan = vi.spyOn(core, 'rescan');
    fs.mkdirSync(path.join(teams.folder, 'tasks'));
    fs.writeFileSync(path.join(teams.folder, 'tasks', 'T-1.json'), '{}');
    fs.appendFileSync(path.join(teams.folder, 'events.jsonl'), '{}\n');
    fs.appendFileSync(path.join(teams.folder, 'metrics.jsonl'), '{}\n');
    await new Promise(resolve => setTimeout(resolve, 900));
    expect(rescan).not.toHaveBeenCalled();
    fs.writeFileSync(path.join(teams.folder, 'team.json'), JSON.stringify({ id: 't1', name: 'Team one', directory: '/work', orchestrator: { sessionId: 'ses_new' } }));
    await vi.waitFor(() => expect(rescan).toHaveBeenCalled(), { timeout: 5000 });
    await vi.waitFor(() => expect(core.teamFor('ses_new')?.id).toBe('t1'), { timeout: 2000 });
    rescan.mockClear();
    fs.mkdirSync(path.join(teams.teamsDir, 't2'));
    await vi.waitFor(() => expect(rescan).toHaveBeenCalled(), { timeout: 5000 });
  });
});
