// G7 C13 for every AOO: a definition does not ask for the missed-run catch-up, a team being always-on is all it takes. A definition made with
// `aoo new` and a second one installed on another team both get it; a team that is not always-on does not.
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { runAoo, type AooContext } from '../../server/aoo/command';
import { AOO_JOB_NAMES, aooJobs } from '../../server/aoo/jobs';
import type { Launchd } from '../../server/aoo/install';
import { ScheduleCatchUp, type ScheduleApi, type ScheduleRecord } from '../../server/inbox/scheduleCatchUp';
import type { Team } from '../../server/model/types';
import { TeamStore } from '../../server/team/store';

let root: string;
let env: NodeJS.ProcessEnv;
let store: TeamStore;
const NOW = Date.parse('2026-12-17T12:30:00.000Z');
const HOUR = 3_600_000;
const iso = (ms: number) => new Date(ms).toISOString();

const team = (id: string, name: string): Team => ({
  id, name, directory: `/tmp/${id}`, workspaceId: 'w', serverId: 's', createdAt: '2026-12-01T00:00:00.000Z', members: [],
  orchestrator: { sessionId: `ses_${id}`, agentId: `agent-${id}`, serverId: 's', adoptedAt: '2026-12-01T00:00:00.000Z' },
  charter: { template: 'x', approval: 'supervised', retire: 'auto', external: 'auto', externalTools: [], externalRead: [], members: [] },
});
const launchd = (): Launchd => ({ present: () => true, run: async () => ({ ok: true, text: '' }) });
const ctx = (): AooContext => ({ env, store, now: () => new Date(NOW), home: join(root, 'home'), launchd: launchd(), print: () => {} });

/** An orchestrator that was in a turn at its 11:00 slot: Paseo recorded that run as failed. */
const missed = (agentId: string): ScheduleRecord => ({
  id: `sched-${agentId}`, name: 'hourly', prompt: 'check', cadence: { type: 'cron', expression: '0 * * * *', timezone: 'UTC' }, target: { type: 'agent', agentId },
  createdAt: iso(NOW - 6 * HOUR), status: 'active', updatedAt: iso(NOW), expiresAt: null, maxRuns: null,
  runs: [
    { id: `a-${agentId}`, scheduledFor: iso(NOW - 3 * HOUR), startedAt: iso(NOW - 3 * HOUR), endedAt: iso(NOW - 3 * HOUR + 1000), status: 'succeeded' },
    { id: `b-${agentId}`, scheduledFor: iso(NOW - 90 * 60_000), startedAt: iso(NOW - 90 * 60_000), endedAt: iso(NOW - 90 * 60_000), status: 'failed', error: `Agent ${agentId} already has an active run` },
  ],
});

const catchUpOver = async (held: ScheduleRecord[]) => {
  const ran: string[] = [];
  const api: ScheduleApi = {
    list: async () => held,
    create: async () => { throw new Error('not expected'); },
    runOnce: async id => { ran.push(id); return held.find(s => s.id === id); },
  };
  await new ScheduleCatchUp({ store, api, agentState: async () => 'idle', now: () => NOW }).run();
  return ran;
};

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'agent-teams-aoo-install-'));
  mkdirSync(join(root, 'home'), { recursive: true });
  env = { AGENT_TEAMS_HOME: join(root, 'ah'), XDG_CONFIG_HOME: join(root, 'cfg') };
  store = new TeamStore(join(root, 'ah', 'teams'), undefined);
  for (const [id, name] of [['one', 'First watcher'], ['two', 'Second watcher'], ['plain', 'Plain team']]) store.save(team(id, name));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe('every always-on orchestrator gets the missed-run catch-up (G7 C13)', () => {
  test('a definition from `aoo new` and a second one on another team: both are caught up, a team that is not always-on is not', async () => {
    expect((await runAoo('new', { name: 'first-watch' }, ctx())).code).toBe(0);
    expect((await runAoo('new', { name: 'second-watch' }, ctx())).code).toBe(0);
    expect((await runAoo('install', { name: 'first-watch', team: 'First watcher', set: ['topic=a'], yes: true }, ctx())).code).toBe(0);
    expect((await runAoo('install', { name: 'second-watch', team: 'Second watcher', set: ['topic=b'], yes: true }, ctx())).code).toBe(0);
    expect(store.get('plain')!.alwaysOn).toBeUndefined();
    const ran = await catchUpOver([missed('agent-one'), missed('agent-two'), missed('agent-plain')]);
    expect(ran.sort()).toEqual(['sched-agent-one', 'sched-agent-two']);
  });

  test('the scaffold asks for nothing: no field or step of the template mentions schedules, and the always-on step is all that marks a team', () => {
    const template = readFileSync(join(__dirname, '../../aoo/_template/aoo.json'), 'utf8');
    expect(template).not.toMatch(/catch|schedule/i);
    expect(JSON.parse(template).steps.map((step: { type: string }) => step.type)).toContain('always-on');
  });

  test('the timer jobs of every always-on orchestrator are one shared list, and the plugin builds its runtime from it', () => {
    const jobs = aooJobs({ budget: async () => 1, offline: async () => 0, catchUp: async () => 2, gate: async () => 3, tidy: async () => 4 });
    expect(jobs.map(job => job.name)).toEqual([...AOO_JOB_NAMES]);
    expect(jobs.find(job => job.name === 'schedule catch-up')).toMatchObject({ firstMs: 120_000, everyMs: 300_000 });
    expect(readFileSync(join(__dirname, '../../index.server.ts'), 'utf8')).toMatch(/jobs: aooJobs\(\{[^}]*catchUp: \(\) => catchUp\.run\(\)/s);
  });
});
