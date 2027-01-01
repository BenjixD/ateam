import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { type AgentState, CATCH_UP_FILE, failureStreak, hasSlotBetween, isMissedRun, ScheduleCatchUp, type ScheduleApi, type ScheduleRecord, type ScheduleRun } from '../../server/inbox/scheduleCatchUp';
import { pauseAlwaysOn, resumeAlwaysOn } from '../../server/team/alwaysOn';
import { makeTeam, NOW, teamStore, tmp } from './helpers';

const HOUR = 3_600_000;
const ORCH = '8143e86e-7bef-4131-9097-c89a243d3de6';
const NEW_ORCH = 'aaaaaaaa-7bef-4131-9097-c89a243d3de6';
const iso = (ms: number) => new Date(ms).toISOString();
const hourly = { type: 'cron' as const, expression: '0 * * * *', timezone: 'UTC' };

const run = (at: number, status: ScheduleRun['status'], error: string | null = null, scheduledFor = at, endedAt = at): ScheduleRun => ({ id: `r${at}-${status}-${scheduledFor}`, scheduledFor: iso(scheduledFor), startedAt: iso(at), endedAt: status === 'running' ? null : iso(endedAt), status, error });
/** Created half an hour ago, or a minute before its first run. */
const schedule = (extra: Partial<ScheduleRecord> = {}): ScheduleRecord => ({
  id: 'ff1cf7c1', name: 'pr-review-hourly', prompt: 'check the PRs', cadence: hourly, target: { type: 'agent', agentId: ORCH }, status: 'active', createdAt: iso(Math.min(NOW - 30 * 60_000, ...(extra.runs ?? []).map(r => Date.parse(r.startedAt) - 60_000))),
  updatedAt: iso(NOW), expiresAt: null, maxRuns: null, runs: [], ...extra,
});
const BUSY = 'Agent 8143e86e-7bef already has an active run';
const BRIDGE = 'Cannot connect the Paseo tool bridge to OpenCode. Install the plugin from /x';
const RESTART = 'Daemon restarted before the scheduled run completed';

type Taken = 'succeeded' | 'busy' | 'running' | 'none' | 'throws' | 'timeout' | 'timeoutFailed';

/** The daemon's schedule calls, in memory: what it holds, and what the pass created and asked to run. What Paseo records for a run asked for is `taken`. */
function fakeApi(held: ScheduleRecord[], now: () => number) {
  const ran: string[] = [];
  const created: Parameters<ScheduleApi['create']>[0][] = [];
  const state = { held, taken: 'succeeded' as Taken, listError: undefined as Error | undefined, calls: 0, createLost: false, alsoManual: false, onList: undefined as (() => void) | undefined };
  const api: ScheduleApi = {
    list: async () => { if (state.listError) throw state.listError; state.onList?.(); return state.held; },
    create: async input => {
      created.push(input);
      const made = schedule({ id: `new${created.length}`, name: input.name, prompt: input.prompt, cadence: input.cadence, target: { type: 'agent', agentId: input.agentId }, maxRuns: input.maxRuns ?? null, expiresAt: input.expiresAt ?? null, createdAt: iso(now()) });
      state.held = [...state.held, made];
      if (state.createLost) throw new Error('the answer was lost');
      return made;
    },
    runOnce: async (id): Promise<ScheduleRecord | undefined> => {
      state.calls += 1;
      if (state.taken === 'throws') throw new Error('daemon unreachable');
      ran.push(id);
      const at = now();
      if (state.taken !== 'none' && state.taken !== 'timeout') {
        const made = state.taken === 'timeoutFailed' ? run(at + state.calls, 'failed', 'model overloaded') : state.taken === 'busy' ? run(at + state.calls, 'failed', BUSY) : run(at + state.calls, state.taken === 'running' ? 'running' : 'succeeded');
        state.held = state.held.map(sch => (sch.id === id ? { ...sch, runs: [...sch.runs, made] } : sch));
      }
      const answer = state.held.find(sch => sch.id === id);
      if (state.alsoManual) state.held = state.held.map(sch => (sch.id === id ? { ...sch, runs: [...sch.runs, run(at + 5_000, 'failed', 'model overloaded')] } : sch));
      return state.taken === 'running' || state.taken === 'timeout' || state.taken === 'timeoutFailed' ? undefined : answer;
    },
  };
  return { api, ran, created, state };
}

function world(held: ScheduleRecord[], opts: { down?: boolean; alwaysOn?: boolean } = {}) {
  const root = tmp('catchup');
  const team = makeTeam('t1t1t1t1-0000-4000-8000-000000000001', {}, opts.alwaysOn === false ? null : {});
  const store = teamStore(root, [team]);
  const clock = { now: NOW };
  const fake = fakeApi(held, () => clock.now);
  const states = new Map<string, AgentState>(opts.down ? [] : [[ORCH, 'idle'], [NEW_ORCH, 'idle']]);
  const make = () => new ScheduleCatchUp({ store, api: fake.api, agentState: async id => states.get(id) ?? 'down', now: () => clock.now });
  const w = { team, store, fake, clock, states, catchUp: make(), entries: () => JSON.parse(readFileSync(join(store.folder(team.id), CATCH_UP_FILE), 'utf8')).schedules as { id: string }[], restart: (at: number) => { clock.now = at; w.catchUp = make(); } };
  return w;
}

describe('hasSlotBetween: a slot of the cadence in (after, now]', () => {
  const at = (hh: number, mm = 0) => Date.parse(`2026-12-17T${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}:00.000Z`);
  test('none missed: the last run was in this slot; one: the next slot has passed; many: several have', () => {
    expect(hasSlotBetween(hourly, at(10), at(10, 59))).toBe(false);
    expect(hasSlotBetween(hourly, at(10), at(11))).toBe(true);
    expect(hasSlotBetween(hourly, at(10), at(11, 30))).toBe(true);
    expect(hasSlotBetween(hourly, at(2), at(12))).toBe(true);
    expect(hasSlotBetween(hourly, at(12), at(12))).toBe(false);
    expect(hasSlotBetween(hourly, at(13), at(12))).toBe(false);
  });
  test('a fixed time of day in a time zone, a day of the week, and a rolling interval', () => {
    const nine = { type: 'cron' as const, expression: '0 9 * * *', timezone: 'America/New_York' };
    expect(hasSlotBetween(nine, at(13, 59), at(14, 1))).toBe(true);
    expect(hasSlotBetween(nine, at(14, 1), at(23))).toBe(false);
    const mondays = { type: 'cron' as const, expression: '0 9 * * 1', timezone: 'UTC' };
    expect(hasSlotBetween(mondays, at(0), at(23))).toBe(false);
    expect(hasSlotBetween(mondays, at(0) - 2 * 24 * HOUR, at(23))).toBe(false);
    expect(hasSlotBetween(mondays, at(0) - 2 * 24 * HOUR, at(23) + 5 * 24 * HOUR)).toBe(true);
    expect(hasSlotBetween({ type: 'every', everyMs: 30 * 60_000 }, at(10), at(10, 29))).toBe(false);
    expect(hasSlotBetween({ type: 'every', everyMs: 30 * 60_000 }, at(10), at(10, 31))).toBe(true);
  });
});

describe('isMissedRun: only the runs the orchestrator could not take', () => {
  test('busy and daemon-restart failures are missed runs; a turn that errored, a permission wait and a success are not', () => {
    expect(isMissedRun(run(NOW, 'failed', BUSY))).toBe(true);
    expect(isMissedRun(run(NOW, 'failed', RESTART))).toBe(true);
    expect(isMissedRun(run(NOW, 'failed', 'Scheduled agent x is waiting for permission'))).toBe(false);
    expect(isMissedRun(run(NOW, 'failed', 'model overloaded'))).toBe(false);
    expect(isMissedRun(run(NOW, 'failed', 'the model said: Daemon restarted before the scheduled run completed, sorry'))).toBe(false);
    expect(isMissedRun(run(NOW, 'failed', 'Agent x already has an active run, and then some'))).toBe(false);
    expect(isMissedRun(run(NOW, 'succeeded'))).toBe(false);
    expect(isMissedRun(run(NOW, 'running'))).toBe(false);
  });

  test('a scheduled run that found no tool bridge is a missed run; the same failure of a run started by hand is not, so a broken bridge is asked once, not in a loop', () => {
    expect(isMissedRun(run(NOW, 'failed', BRIDGE, NOW - 400))).toBe(true);
    expect(isMissedRun(run(NOW, 'failed', `Error: ${BRIDGE}`, NOW - 400))).toBe(true);
    expect(isMissedRun(run(NOW, 'failed', BRIDGE))).toBe(false);
    expect(isMissedRun(run(NOW, 'failed', `the model said: ${BRIDGE}`, NOW - 400))).toBe(false);
  });
});


describe('a schedule that fires on its orchestrator (G7 C13)', () => {
  test('Paseo was down over slots (a reboot, a restart): it records nothing for them, and they are one run when the orchestrator is up; at 12:30 with the last run at 10:00, once', async () => {
    const w = world([schedule({ runs: [run(NOW - 5 * HOUR, 'succeeded'), run(NOW - 2 * HOUR, 'succeeded')] })]);
    w.clock.now = NOW - 2 * HOUR + 5 * 60_000;
    await w.catchUp.run();
    w.restart(NOW + 32 * 60_000);
    expect(await w.catchUp.run()).toEqual([{ team: w.team.id, action: 'asked', schedule: 'ff1cf7c1', failed: 0 }]);
    await w.catchUp.run();
    w.clock.now += 20 * 60_000;
    await w.catchUp.run();
    expect(w.fake.ran).toEqual(['ff1cf7c1']);
  });

  test('down over a slot and the orchestrator still down: nothing until it is up, then once; one slot is one run; a slot that ran, or none, is none; the first look ever finds nothing', async () => {
    const restarted = (runs: ScheduleRun[], downFrom: number, back: number, opts: { down?: boolean } = {}) => {
      const w = world([schedule({ runs })], opts);
      w.clock.now = downFrom;
      return w.catchUp.run().then(() => { w.restart(back); return w; });
    };
    const down = await restarted([run(NOW - 3 * HOUR, 'succeeded')], NOW - 3 * HOUR + 60_000, NOW + 60_000, { down: true });
    await down.catchUp.run();
    down.states.set(ORCH, 'idle');
    await down.catchUp.run();
    await down.catchUp.run();
    const one = await restarted([run(NOW - HOUR, 'succeeded')], NOW - HOUR + 60_000, NOW + 10 * 60_000);
    await one.catchUp.run();
    const onTime = await restarted([run(NOW, 'succeeded', null, NOW - 500, NOW + 4_000)], NOW - HOUR + 60_000, NOW + 50 * 60_000);
    await onTime.catchUp.run();
    const none = await restarted([run(NOW - HOUR, 'succeeded')], NOW - 10 * 60_000, NOW - 5 * 60_000);
    await none.catchUp.run();
    const first = world([schedule({ runs: [run(NOW - 3 * HOUR, 'succeeded')] })]);
    await first.catchUp.run();
    expect([down.fake.ran, one.fake.ran, onTime.fake.ran, none.fake.ran, first.fake.ran]).toEqual([['ff1cf7c1'], ['ff1cf7c1'], [], [], []]);
  });

  test('a long turn that covered slots is not offline: the schedule ran, and ended after them; one still going is not either', async () => {
    const long = world([schedule({ runs: [run(NOW - 3 * HOUR, 'succeeded', null, NOW - 3 * HOUR, NOW + 20 * 60_000)] })]);
    long.clock.now = NOW - 2 * HOUR;
    await long.catchUp.run();
    long.restart(NOW + 30 * 60_000);
    await long.catchUp.run();
    const going = world([schedule({ runs: [run(NOW - 3 * HOUR, 'running')] })]);
    going.clock.now = NOW - 2 * HOUR;
    await going.catchUp.run();
    going.restart(NOW + 30 * 60_000);
    await going.catchUp.run();
    expect([long.fake.ran, going.fake.ran]).toEqual([[], []]);
  });

  test('a pause is not offline: slots that fell while the plugin was down and the team paused are dropped; a pause and a resume between two passes are not downtime', async () => {
    const team = world([schedule({ runs: [run(NOW - HOUR, 'succeeded')] })]);
    team.clock.now = NOW - HOUR + 60_000;
    await team.catchUp.run();
    pauseAlwaysOn(team.store, team.team.id, { by: 'budget', reason: 'daily budget', now: new Date(NOW) });
    team.restart(NOW + 5 * HOUR);
    await team.catchUp.run();
    resumeAlwaysOn(team.store, team.team.id);
    team.clock.now += 5 * 60_000;
    await team.catchUp.run();
    expect(team.fake.ran).toEqual([]);

    const own = world([schedule({ status: 'paused', runs: [run(NOW - HOUR, 'succeeded')] })]);
    own.clock.now = NOW - HOUR + 60_000;
    await own.catchUp.run();
    own.restart(NOW + 5 * HOUR);
    await own.catchUp.run();
    own.fake.state.held = own.fake.state.held.map(sch => ({ ...sch, status: 'active' as const }));
    own.clock.now += 5 * 60_000;
    await own.catchUp.run();

    const between = world([schedule({ runs: [run(NOW - 2 * HOUR, 'succeeded')] })]);
    between.clock.now = NOW - 2 * HOUR + 60_000;
    await between.catchUp.run();
    between.clock.now = NOW - 2 * HOUR + 3 * 60_000;
    await between.catchUp.run();
    between.fake.state.held = between.fake.state.held.map(sch => ({ ...sch, runs: [...sch.runs, run(NOW - HOUR + 30_000, 'succeeded')] }));
    between.clock.now = NOW + 3 * 60_000;
    await between.catchUp.run();
    expect([own.fake.ran, between.fake.ran]).toEqual([[], []]);
  });

  test('a run that failed after the restart does not hide the slot that fell while Paseo was down', async () => {
    const w = world([schedule({ runs: [run(NOW - 2 * HOUR, 'succeeded')] })]);
    w.clock.now = NOW - 2 * HOUR + 60_000;
    await w.catchUp.run();
    w.restart(NOW - 60_000);
    w.fake.state.held = w.fake.state.held.map(sch => ({ ...sch, runs: [...sch.runs, run(NOW + 800, 'failed', 'model overloaded', NOW)] }));
    w.clock.now = NOW + 60_000;
    expect(await w.catchUp.run()).toEqual([{ team: w.team.id, action: 'asked', schedule: 'ff1cf7c1', failed: 0 }]);
  });

  test('a schedule the user paused before the restart and resumed after Paseo came back, before the first look: the slots of the pause are dropped', async () => {
    const w = world([schedule({ status: 'paused', runs: [run(NOW - 2 * HOUR, 'succeeded')] })]);
    w.clock.now = NOW - 2 * HOUR + 60_000;
    await w.catchUp.run();
    w.restart(NOW + 10 * 60_000);
    w.fake.state.held = w.fake.state.held.map(sch => ({ ...sch, status: 'active' as const, updatedAt: iso(NOW + 11 * 60_000) }));
    w.clock.now = NOW + 12 * 60_000;
    await w.catchUp.run();
    w.clock.now += 5 * 60_000;
    await w.catchUp.run();
    expect(w.fake.ran).toEqual([]);
  });

  test('a schedule resumed before the outage: Paseo\'s start rewrites its updatedAt when it skips a slot, and that is not the resume: the skipped slot is run once', async () => {
    const w = world([schedule({ status: 'paused', runs: [run(NOW - 2 * HOUR, 'succeeded')] })]);
    w.clock.now = NOW - 2 * HOUR + 60_000;
    await w.catchUp.run();
    w.restart(NOW + 2 * 60_000);
    w.fake.state.held = w.fake.state.held.map(sch => ({ ...sch, status: 'active' as const, updatedAt: iso(NOW + 60_000) }));
    w.clock.now = NOW + 3 * 60_000;
    expect(await w.catchUp.run()).toEqual([{ team: w.team.id, action: 'asked', schedule: 'ff1cf7c1', failed: 0 }]);
  });

  test('the ask is the run the daemon answered with: a model error of someone else\'s manual run in the same moments does not settle it', async () => {
    const w = world([schedule({ runs: [run(NOW - HOUR, 'failed', BUSY)] })]);
    w.fake.state.taken = 'busy';
    w.fake.state.alsoManual = true;
    await w.catchUp.run();
    w.fake.state.alsoManual = false;
    w.fake.state.taken = 'succeeded';
    w.clock.now = NOW + 5 * 60_000;
    await w.catchUp.run();
    expect(w.fake.ran).toEqual(['ff1cf7c1', 'ff1cf7c1']);
  });

  test('no answer from the daemon (a long turn): the run it made, failing later in a model error, is the ask\'s and is not asked again', async () => {
    const w = world([schedule({ runs: [run(NOW - HOUR, 'failed', BUSY)] })]);
    w.fake.state.taken = 'timeoutFailed';
    await w.catchUp.run();
    w.clock.now += 5 * 60_000;
    await w.catchUp.run();
    w.clock.now += 5 * 60_000;
    await w.catchUp.run();
    expect(w.fake.ran).toEqual(['ff1cf7c1']);
  });

  test('no answer from the daemon and two runs failing in the same moments (the ask\'s and someone else\'s): the ask reached Paseo and ran, so it is not sent again', async () => {
    const w = world([schedule({ runs: [run(NOW - HOUR, 'failed', BUSY)] })]);
    w.fake.state.taken = 'timeoutFailed';
    w.fake.state.alsoManual = true;
    for (let i = 0; i < 8; i += 1) {
      await w.catchUp.run();
      w.clock.now += 5 * 60_000;
    }
    expect(w.fake.ran).toEqual(['ff1cf7c1']);
  });

  test('a slot Paseo served between its recovery and the plugin starting is not dropped: the run it made (slot 11:00, started 11:00:02) covers it', async () => {
    const w = world([schedule({ runs: [run(NOW - 2 * HOUR, 'succeeded')] })]);
    w.clock.now = NOW - 5 * 60_000;
    await w.catchUp.run();
    w.restart(NOW + 1_000);
    w.fake.state.held = w.fake.state.held.map(sch => ({ ...sch, runs: [...sch.runs, run(NOW + 2_000, 'succeeded', null, NOW, NOW + 30_000)] }));
    w.clock.now = NOW + 60_000;
    await w.catchUp.run();
    expect(w.fake.ran).toEqual([]);
  });

  test('a run on time just before Paseo went down does not hide the slots it dropped afterwards', async () => {
    const w = world([schedule({ runs: [run(NOW - 2 * HOUR, 'succeeded')] })]);
    w.clock.now = NOW - 2 * 60_000;
    await w.catchUp.run();
    w.fake.state.held = w.fake.state.held.map(sch => ({ ...sch, runs: [...sch.runs, run(NOW + 500, 'succeeded', null, NOW, NOW + 30_000)] }));
    w.restart(NOW + 2.5 * HOUR);
    w.clock.now += 60_000;
    expect(await w.catchUp.run()).toEqual([{ team: w.team.id, action: 'asked', schedule: 'ff1cf7c1', failed: 0 }]);
  });

  test('a manual run long after the ask is not the ask either: the missed runs are still asked', async () => {
    const w = world([schedule({ runs: [run(NOW - HOUR, 'failed', BUSY)] })]);
    w.fake.state.taken = 'none';
    await w.catchUp.run();
    w.fake.state.held = w.fake.state.held.map(sch => ({ ...sch, runs: [...sch.runs, run(NOW + 10 * 60_000, 'failed', 'model overloaded')] }));
    w.clock.now = NOW + 15 * 60_000;
    w.fake.state.taken = 'succeeded';
    await w.catchUp.run();
    expect(w.fake.ran).toEqual(['ff1cf7c1', 'ff1cf7c1']);
  });

  test('a run the schedule fired itself is not the ask: if the ask was not taken and a scheduled run ended in an error meanwhile, the missed runs are still asked', async () => {
    const w = world([schedule({ runs: [run(NOW - HOUR, 'failed', BUSY)] })]);
    w.fake.state.taken = 'none';
    await w.catchUp.run();
    w.fake.state.held = w.fake.state.held.map(sch => ({ ...sch, runs: [...sch.runs, run(NOW + HOUR + 800, 'failed', 'model overloaded', NOW + HOUR)] }));
    w.clock.now = NOW + HOUR + 10_000;
    w.fake.state.taken = 'succeeded';
    await w.catchUp.run();
    expect(w.fake.ran).toEqual(['ff1cf7c1', 'ff1cf7c1']);
  });

  test('on time: every run succeeded, so nothing is run', async () => {
    const w = world([schedule({ runs: [run(NOW - 3 * HOUR, 'succeeded'), run(NOW - 2 * HOUR, 'succeeded'), run(NOW - HOUR, 'succeeded')] })]);
    expect(await w.catchUp.run()).toEqual([{ team: w.team.id, action: 'ok' }]);
    expect(w.fake.ran).toEqual([]);
  });

  test('none missed: a schedule that has not run yet, or one whose failure was no missed run, runs nothing', async () => {
    const w = world([schedule(), schedule({ id: 'b2', runs: [run(NOW - HOUR, 'failed', 'model overloaded')] })]);
    expect(await w.catchUp.run()).toEqual([{ team: w.team.id, action: 'ok' }]);
    expect(w.fake.ran).toEqual([]);
  });

  test('one missed (the orchestrator was in a turn at the slot): it is run once, and not again on the next passes', async () => {
    const w = world([schedule({ runs: [run(NOW - 3 * HOUR, 'succeeded'), run(NOW - HOUR, 'failed', BUSY)] })]);
    expect(await w.catchUp.run()).toEqual([{ team: w.team.id, action: 'asked', schedule: 'ff1cf7c1', failed: 1 }]);
    w.clock.now += 10 * 60_000;
    await w.catchUp.run();
    await w.catchUp.run();
    expect(w.fake.ran).toEqual(['ff1cf7c1']);
  });

  test('many missed (Paseo restarted over several slots, or the orchestrator was busy for hours): exactly one run', async () => {
    const failures = [4, 3, 2, 1].map(h => run(NOW - h * HOUR, 'failed', h % 2 ? RESTART : BUSY));
    const w = world([schedule({ runs: [run(NOW - 5 * HOUR, 'succeeded'), ...failures] })]);
    expect(await w.catchUp.run()).toMatchObject([{ action: 'asked', failed: 4 }]);
    await w.catchUp.run();
    expect(w.fake.ran).toHaveLength(1);
  });

  test('a run that succeeds after the failures settles them: a later pass has nothing to catch up', async () => {
    const w = world([schedule({ runs: [run(NOW - 3 * HOUR, 'failed', BUSY), run(NOW - 2 * HOUR, 'succeeded'), run(NOW - HOUR, 'succeeded')] })]);
    await w.catchUp.run();
    expect(w.fake.ran).toEqual([]);
  });

  test('a failure after the catch-up is a new missed run, and is run once again', async () => {
    const w = world([schedule({ runs: [run(NOW - 2 * HOUR, 'failed', BUSY)] })]);
    await w.catchUp.run();
    w.clock.now += HOUR;
    w.fake.state.held = w.fake.state.held.map(sch => ({ ...sch, runs: [...sch.runs, run(NOW + 30 * 60_000, 'failed', RESTART)] }));
    await w.catchUp.run();
    expect(w.fake.ran).toEqual(['ff1cf7c1', 'ff1cf7c1']);
  });

  test('the orchestrator is offline: nothing is run until it is up, and then once', async () => {
    const w = world([schedule({ runs: [run(NOW - HOUR, 'failed', RESTART)] })], { down: true });
    expect(await w.catchUp.run()).toEqual([{ team: w.team.id, action: 'offline', role: 'orchestrator' }]);
    w.clock.now += HOUR;
    await w.catchUp.run();
    expect(w.fake.ran).toEqual([]);
    w.states.set(ORCH, 'idle');
    expect(await w.catchUp.run()).toMatchObject([{ action: 'asked' }]);
    await w.catchUp.run();
    expect(w.fake.ran).toEqual(['ff1cf7c1']);
  });

  test('the orchestrator is in a turn: the run waits for it to be idle instead of failing again', async () => {
    const w = world([schedule({ runs: [run(NOW - HOUR, 'failed', BUSY)] })]);
    w.states.set(ORCH, 'running');
    expect(await w.catchUp.run()).toEqual([{ team: w.team.id, action: 'busy', role: 'orchestrator' }]);
    expect(w.fake.ran).toEqual([]);
    w.states.set(ORCH, 'idle');
    await w.catchUp.run();
    expect(w.fake.ran).toEqual(['ff1cf7c1']);
  });

  test('judged by the runs Paseo records, not by the call: a run that was busy again is asked again, one that was not recorded too, one that is going or done is not', async () => {
    const w = world([schedule({ runs: [run(NOW - HOUR, 'failed', BUSY)] })]);
    w.fake.state.taken = 'busy';
    await w.catchUp.run();
    w.clock.now += 5 * 60_000;
    w.fake.state.taken = 'none';
    await w.catchUp.run();
    w.clock.now += 5 * 60_000;
    w.fake.state.taken = 'running';
    await w.catchUp.run();
    expect(w.fake.ran).toHaveLength(3);
    for (let pass = 0; pass < 3; pass++) { w.clock.now += 5 * 60_000; await w.catchUp.run(); }
    expect(w.fake.ran).toHaveLength(3);
    w.fake.state.held = w.fake.state.held.map(sch => ({ ...sch, runs: sch.runs.map(r => (r.status === 'running' ? { ...r, status: 'succeeded' as const } : r)) }));
    await w.catchUp.run();
    expect(w.fake.ran).toHaveLength(3);
  });

  test('a run that could not be asked for is not marked as done: the next pass asks again', async () => {
    const w = world([schedule({ runs: [run(NOW - HOUR, 'failed', BUSY)] })]);
    w.fake.state.taken = 'throws';
    expect(await w.catchUp.run()).toMatchObject([{ action: 'error', error: 'daemon unreachable' }]);
    w.fake.state.taken = 'succeeded';
    await w.catchUp.run();
    await w.catchUp.run();
    expect(w.fake.ran).toEqual(['ff1cf7c1']);
  });

  test('one schedule failing does not make another be run again: A is asked, B throws, and A is not asked on the next pass', async () => {
    const a = schedule({ id: 'a', name: 'a', runs: [run(NOW - HOUR, 'failed', BUSY)] });
    const b = schedule({ id: 'b', name: 'b', runs: [run(NOW - HOUR, 'failed', BUSY)] });
    const w = world([a, b]);
    const original = w.fake.api.runOnce;
    w.fake.api.runOnce = async id => { if (id === 'b') throw new Error('boom'); return original(id); };
    expect(await w.catchUp.run()).toMatchObject([{ action: 'asked', schedule: 'a' }, { action: 'error', error: 'boom' }]);
    w.fake.api.runOnce = original;
    await w.catchUp.run();
    expect(w.fake.ran).toEqual(['a', 'b']);
  });

  test('a pass that is still going is not joined by another', async () => {
    const w = world([schedule({ runs: [run(NOW - HOUR, 'failed', BUSY)] })]);
    const [first, second] = await Promise.all([w.catchUp.run(), w.catchUp.run()]);
    expect([first.length, second.length].sort()).toEqual([0, 1]);
    expect(w.fake.ran).toEqual(['ff1cf7c1']);
  });

  test('a paused schedule (the user\'s) and a paused team are left alone; a team that is not always-on is not looked at', async () => {
    const missed = [run(NOW - HOUR, 'failed', BUSY)];
    const user = world([schedule({ status: 'paused', runs: missed })]);
    await user.catchUp.run();
    const budget = world([schedule({ runs: missed })]);
    pauseAlwaysOn(budget.store, budget.team.id, { by: 'budget', reason: 'daily budget', now: new Date(NOW) });
    await budget.catchUp.run();
    const plain = world([schedule({ runs: missed })], { alwaysOn: false });
    await plain.catchUp.run();
    expect([user.fake.ran, budget.fake.ran, plain.fake.ran]).toEqual([[], [], []]);
  });

  test('a schedule of another agent is not the team\'s', async () => {
    const w = world([schedule({ target: { type: 'agent', agentId: 'ffffffff-0000-0000-0000-000000000000' }, runs: [run(NOW - HOUR, 'failed', BUSY)] }), schedule({ id: 'n', target: { type: 'new-agent' }, runs: [run(NOW - HOUR, 'failed', BUSY)] })]);
    await w.catchUp.run();
    expect(w.fake.ran).toEqual([]);
  });

  test('a failing look at one team says so', async () => {
    const w = world([]);
    w.fake.state.listError = new Error('daemon down');
    expect(await w.catchUp.run()).toEqual([{ team: w.team.id, action: 'error', error: 'daemon down' }]);
  });
});

describe('a schedule Paseo completed because its orchestrator was archived or replaced (G7 C13)', () => {
  /** The pass that saw the schedule alive, then the orchestrator replaced and Paseo having completed the schedule. */
  async function replaced(runs: ScheduleRun[], now: number, extra: Partial<ScheduleRecord> = {}, before: Partial<ScheduleRecord> = {}) {
    const alive = schedule({ runs, ...before });
    const w = world([alive]);
    await w.catchUp.run();
    w.fake.state.held = [{ ...alive, status: 'completed', ...extra }];
    w.store.save({ ...w.team, orchestrator: { ...w.team.orchestrator!, agentId: NEW_ORCH }, members: [{ ...w.team.members[0]!, agentId: NEW_ORCH }, w.team.members[1]!] });
    w.clock.now = now;
    return w;
  }
  const ok = (at: number) => [run(at, 'succeeded')];

  test('it is created again on the new orchestrator, and run once when a slot fell in between; not again after', async () => {
    const w = await replaced(ok(NOW - HOUR), NOW + 2 * HOUR + 30 * 60_000);
    expect(await w.catchUp.run()).toEqual([{ team: w.team.id, action: 'recreated', schedule: 'new1', owed: true }]);
    expect(w.fake.created).toMatchObject([{ name: 'pr-review-hourly', prompt: 'check the PRs', cadence: hourly, agentId: NEW_ORCH }]);
    expect(await w.catchUp.run()).toMatchObject([{ action: 'asked', schedule: 'new1' }]);
    await w.catchUp.run();
    await w.catchUp.run();
    expect(w.fake.created).toHaveLength(1);
    expect(w.fake.ran).toEqual(['new1']);
  });

  test('the run owed survives a failed ask: the schedule is already created again, and the next pass asks', async () => {
    const w = await replaced(ok(NOW - HOUR), NOW + 3 * HOUR);
    await w.catchUp.run();
    w.fake.state.taken = 'throws';
    await w.catchUp.run();
    w.fake.state.taken = 'succeeded';
    await w.catchUp.run();
    await w.catchUp.run();
    expect(w.fake.ran).toEqual(['new1']);
    expect(w.fake.created).toHaveLength(1);
  });

  test('a slow listing before the dispatch does not make the ask miss its window: a run owed is settled by the run it asked for, not asked again', async () => {
    const w = await replaced(ok(NOW - HOUR), NOW + 60_000);
    await w.catchUp.run();
    w.fake.state.onList = () => { w.clock.now += 40_000; };
    await w.catchUp.run();
    w.fake.state.onList = undefined;
    await w.catchUp.run();
    w.clock.now += 5 * 60_000;
    await w.catchUp.run();
    expect(w.fake.ran).toEqual(['new1']);
  });

  test('a create whose answer was lost is found and adopted, not made twice or forgotten: named or not', async () => {
    for (const name of ['pr-review-hourly', null]) {
      const w = await replaced(ok(NOW - HOUR), NOW + 3 * HOUR, {}, { name });
      w.fake.state.createLost = true;
      expect(await w.catchUp.run()).toMatchObject([{ action: 'error', error: 'the answer was lost' }]);
      w.fake.state.createLost = false;
      expect(await w.catchUp.run()).toEqual([{ team: w.team.id, action: 'recreated', schedule: 'new1', owed: true }]);
      expect(await w.catchUp.run()).toMatchObject([{ action: 'asked', schedule: 'new1' }]);
      await w.catchUp.run();
      expect(w.fake.created).toHaveLength(1);
      expect(w.fake.ran).toEqual(['new1']);
    }
  });

  test('no slot fell in between: it is created again and nothing is run', async () => {
    const w = await replaced(ok(NOW), NOW + 20 * 60_000);
    expect(await w.catchUp.run()).toEqual([{ team: w.team.id, action: 'recreated', schedule: 'new1', owed: false }]);
    await w.catchUp.run();
    expect(w.fake.ran).toEqual([]);
  });

  test('an attempt that failed in its slot (a model error) is not a missed slot: replaced ten minutes after it, nothing is run', async () => {
    const w = await replaced([run(NOW - HOUR, 'succeeded'), run(NOW, 'failed', 'model overloaded')], NOW + 10 * 60_000);
    await w.catchUp.run();
    await w.catchUp.run();
    expect(w.fake.created).toHaveLength(1);
    expect(w.fake.ran).toEqual([]);
  });

  test('a sparse cadence missed for more than two weeks still gets its run: a monthly schedule, back after 20 days', async () => {
    const monthly = { type: 'cron' as const, expression: '0 9 1 * *', timezone: 'UTC' };
    const last = Date.parse('2026-12-01T09:00:00.000Z');
    const w = await replaced(ok(last), Date.parse('2027-01-02T00:00:00.000Z'), {}, { cadence: monthly });
    expect(await w.catchUp.run()).toMatchObject([{ action: 'recreated', owed: true }]);
  });

  test('replaced a minute after a slot: that slot is owed, no grace (the old agent could not take it)', async () => {
    const w = await replaced(ok(NOW - HOUR), NOW + 60_000);
    expect(await w.catchUp.run()).toEqual([{ team: w.team.id, action: 'recreated', schedule: 'new1', owed: true }]);
  });

  test('a schedule that never ran is counted from its creation', async () => {
    const w = await replaced([], NOW + 3 * HOUR);
    expect(await w.catchUp.run()).toMatchObject([{ action: 'recreated', owed: true }]);
  });

  test('runs lost to a busy orchestrator before it was replaced are owed too', async () => {
    const w = await replaced([run(NOW - 3 * HOUR, 'succeeded'), run(NOW - HOUR, 'failed', BUSY)], NOW - HOUR + 10 * 60_000);
    expect(await w.catchUp.run()).toMatchObject([{ action: 'recreated', owed: true }]);
  });

  test('the new orchestrator is not up yet: nothing is created, and it is once it is', async () => {
    const w = await replaced(ok(NOW - HOUR), NOW + 3 * HOUR);
    w.states.delete(NEW_ORCH);
    expect(await w.catchUp.run()).toEqual([{ team: w.team.id, action: 'offline', role: 'orchestrator' }]);
    expect(w.fake.created).toEqual([]);
    w.states.set(NEW_ORCH, 'idle');
    await w.catchUp.run();
    expect(w.fake.created).toHaveLength(1);
  });

  test('what is left of its run limit and its expiry go with it', async () => {
    const limited = await replaced([run(NOW - 3 * HOUR, 'succeeded'), run(NOW - 2 * HOUR, 'succeeded'), run(NOW - HOUR, 'succeeded')], NOW + HOUR, { maxRuns: 10, expiresAt: iso(NOW + 24 * HOUR) }, { maxRuns: 10, expiresAt: iso(NOW + 24 * HOUR) });
    await limited.catchUp.run();
    expect(limited.fake.created).toMatchObject([{ maxRuns: 7, expiresAt: iso(NOW + 24 * HOUR) }]);
  });

  test('one that was paused, that the user deleted, that reached its run limit or expiry, that is still on its own agent, or that is already replaced by name, is not brought back', async () => {
    const paused = await replaced(ok(NOW - HOUR), NOW + 3 * HOUR, {}, { status: 'paused' });
    await paused.catchUp.run();
    const deleted = await replaced(ok(NOW - HOUR), NOW + 3 * HOUR);
    deleted.fake.state.held = [];
    await deleted.catchUp.run();
    const limited = await replaced(ok(NOW - HOUR), NOW + 3 * HOUR, { maxRuns: 1 }, { maxRuns: 1 });
    await limited.catchUp.run();
    const expired = await replaced(ok(NOW - HOUR), NOW + 3 * HOUR, { expiresAt: iso(NOW) });
    await expired.catchUp.run();
    const same = world([schedule({ runs: ok(NOW - HOUR) })]);
    await same.catchUp.run();
    same.fake.state.held = [{ ...same.fake.state.held[0]!, status: 'completed' }];
    same.clock.now += 3 * HOUR;
    await same.catchUp.run();
    const again = await replaced(ok(NOW - HOUR), NOW + 3 * HOUR);
    again.fake.state.held = [...again.fake.state.held, schedule({ id: 'same', target: { type: 'agent', agentId: NEW_ORCH } })];
    await again.catchUp.run();
    expect([paused, deleted, limited, expired, same, again].map(w => w.fake.created.length)).toEqual([0, 0, 0, 0, 0, 0]);
    expect(deleted.entries()).toEqual([]);
  });
});


describe('a schedule whose runs keep failing is told to the inbox (G7)', () => {
  const KEY = '[System Error] x-api-key header is required';
  const failing = (n: number, error = KEY) => Array.from({ length: n }, (_, i) => run(NOW - (n - i) * 15 * 60_000, 'failed', error));
  const tellerFor = () => {
    const told: Array<{ team: string; kind: string; title: string; text?: string }> = [];
    return { told, teller: { tell: async (input: (typeof told)[number]) => { told.push(input); return { written: true as const, entry: input as never }; } } };
  };
  const over = (runs: ScheduleRun[], teller: ReturnType<typeof tellerFor>['teller']) => {
    const w = world([schedule({ runs })]);
    return { w, catchUp: new ScheduleCatchUp({ store: w.store, api: w.fake.api, agentState: async () => 'down', now: () => w.clock.now, teller }) };
  };

  test('the streak counts failed runs up to the last success and skips slots lost to a busy agent', () => {
    expect(failureStreak([run(NOW - 4 * HOUR, 'succeeded'), ...failing(2)].map(r => r)).length).toBe(2);
    expect(failureStreak([...failing(2), run(NOW - 1000, 'succeeded')]).length).toBe(0);
    expect(failureStreak([...failing(2), run(NOW - 1000, 'failed', BUSY), run(NOW - 500, 'running')]).length).toBe(2);
  });

  test('two failed runs tell nothing; the third tells once, with the error and no key, and a repeat of the same error is not told again', async () => {
    const { told, teller } = tellerFor();
    const two = over(failing(2), teller);
    await two.catchUp.run();
    expect(told).toEqual([]);
    const three = over(failing(3), teller);
    await three.catchUp.run();
    await three.catchUp.run();
    expect(told).toHaveLength(1);
    expect(told[0]).toMatchObject({ team: three.w.team.id, kind: 'schedule', title: 'Schedule "pr-review-hourly" failed its last 3 runs' });
    expect(told[0]!.text).toContain('x-api-key header is required');
  });

  test('a success clears it, so a later streak with the same error is told again; a different error is told at once', async () => {
    const { told, teller } = tellerFor();
    const { w, catchUp } = over(failing(3), teller);
    await catchUp.run();
    w.fake.state.held = w.fake.state.held.map(s => ({ ...s, runs: [...s.runs, run(NOW - 60_000, 'succeeded')] }));
    await catchUp.run();
    w.fake.state.held = w.fake.state.held.map(s => ({ ...s, runs: [...s.runs, ...failing(3, 'Model unavailable').map((r, i) => ({ ...r, id: `again${i}`, startedAt: iso(NOW - 50_000 + i), scheduledFor: iso(NOW - 50_000 + i) }))] }));
    await catchUp.run();
    expect(told.map(t => t.text!.split('.')[0])).toEqual([KEY, 'Model unavailable']);
  });

  test('one streak, one notice for each error text: an error that comes back after another is not told twice', async () => {
    const OTHER = 'Model unavailable: openrouter/x';
    const { told, teller } = tellerFor();
    const { w, catchUp } = over(failing(3), teller);
    await catchUp.run();
    const more = (error: string, n: number) => { w.fake.state.held = w.fake.state.held.map(s => ({ ...s, runs: [...s.runs, run(NOW - 40_000 + n, 'failed', error)] })); };
    more(OTHER, 10);
    await catchUp.run();
    expect(told).toHaveLength(2);
    more(KEY, 20);
    await catchUp.run();
    more(OTHER, 30);
    await catchUp.run();
    expect(told).toHaveLength(2);
  });

  test('a success and three new failures between two passes are another streak, told again with the same error', async () => {
    const { told, teller } = tellerFor();
    const { w, catchUp } = over(failing(3), teller);
    await catchUp.run();
    const later = (n: number) => NOW - 40_000 + n;
    w.fake.state.held = w.fake.state.held.map(s => ({ ...s, runs: [...s.runs, run(later(0), 'succeeded'), ...failing(3).map((r, i) => ({ ...r, id: `next${i}`, startedAt: iso(later(10 + i)), scheduledFor: iso(later(10 + i)) }))] }));
    await catchUp.run();
    expect(told).toHaveLength(2);
  });

  test('a notice that cannot be written does not stop the pass, and is tried again at the next one', async () => {
    let fail = true;
    const told: string[] = [];
    const teller = { tell: async (input: { title: string }) => { if (fail) throw new Error('inbox full'); told.push(input.title); return { written: true as const, entry: input as never }; } };
    const { catchUp } = over(failing(3), teller as never);
    await expect(catchUp.run()).resolves.toBeDefined();
    expect(told).toEqual([]);
    fail = false;
    await catchUp.run();
    expect(told).toHaveLength(1);
  });

  test('no teller, no notice (and nothing breaks)', async () => {
    const w = world([schedule({ runs: failing(4) })]);
    await expect(w.catchUp.run()).resolves.toBeDefined();
  });

  test('the plugin gives the catch-up the teller', () => {
    expect(readFileSync(join(__dirname, '../../index.server.ts'), 'utf8')).toMatch(/new ScheduleCatchUp\(\{ store, log, teller \}\)/);
  });
});

describe('a lost slot is told, and a run that cannot start is tried again (G7 not-working list)', () => {
  const tellerFor = () => {
    const told: Array<{ team: string; kind: string; title: string; text?: string }> = [];
    return { told, teller: { tell: async (input: (typeof told)[number]) => { told.push(input); return { written: true as const, entry: input as never }; } } };
  };
  const over = (runs: ScheduleRun[], teller: ReturnType<typeof tellerFor>['teller']) => {
    const w = world([schedule({ runs })]);
    return { w, catchUp: new ScheduleCatchUp({ store: w.store, api: w.fake.api, agentState: async () => 'idle', now: () => w.clock.now, teller }) };
  };

  test('two slots lost to a busy orchestrator and one to the tool bridge are one run, and one line in the inbox says so', async () => {
    const { told, teller } = tellerFor();
    const { w, catchUp } = over([run(NOW - 3 * HOUR, 'succeeded'), run(NOW - 2 * HOUR, 'failed', BUSY, NOW - 2 * HOUR - 400), run(NOW - HOUR, 'failed', BRIDGE, NOW - HOUR - 400), run(NOW - 60_000, 'failed', BUSY, NOW - 60_400)], teller);
    expect(await catchUp.run()).toEqual([{ team: w.team.id, action: 'asked', schedule: 'ff1cf7c1', failed: 3 }]);
    expect(w.fake.ran).toEqual(['ff1cf7c1']);
    expect(told).toHaveLength(1);
    expect(told[0]).toMatchObject({ kind: 'schedule', title: 'Schedule "pr-review-hourly": 3 runs could not start' });
    expect(told[0]!.text).toContain('already has an active run');
    await catchUp.run();
    expect(w.fake.ran).toEqual(['ff1cf7c1']);
  });

  test('slots dropped while the plugin was down are caught up without a notice (nothing failed); a bridge that stays broken is asked once for each failed slot, not every pass', async () => {
    const { told, teller } = tellerFor();
    const { w, catchUp } = over([run(NOW - HOUR, 'failed', BRIDGE, NOW - HOUR - 400)], teller);
    w.fake.state.taken = 'timeoutFailed';
    await catchUp.run();
    await catchUp.run();
    w.clock.now += 5 * 60_000;
    await catchUp.run();
    expect(w.fake.ran).toEqual(['ff1cf7c1']);
    expect(told).toHaveLength(1);
    const quiet = over([run(NOW - 3 * HOUR, 'succeeded')], tellerFor().teller);
    expect(await quiet.catchUp.run()).toEqual([{ team: quiet.w.team.id, action: 'ok' }]);
  });
});
