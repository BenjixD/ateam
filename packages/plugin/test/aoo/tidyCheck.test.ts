import { existsSync, mkdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { AOO_JOB_NAMES, aooJobs, TIDY_EVERY_MS } from '../../server/aoo/jobs';
import { TIDY_CHECK_EVERY_MS, TIDY_CHECK_FILE, TidyCheck } from '../../server/aoo/tidyCheck';
import { applyProjectUpdate, emptyProject } from '../../server/model';
import { pauseAlwaysOn } from '../../server/team/alwaysOn';
import { makeTeam, NOW, teamStore, tmp } from '../inbox/helpers';

const DAY = 24 * 3_600_000;
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

/** An always-on team whose goal G1 is done and whose G2 is active, with `old` reports of G1 and `live` of G2, all ten days old. */
function world(old: number, live: number, outcome = false, log = 0) {
  const root = tmp('tidycheck');
  roots.push(root);
  const project = emptyProject();
  applyProjectUpdate(project, { add: [{ kind: 'goal', text: 'G1: first' }, { kind: 'goal', text: 'G2: second' }] }, '2026-12-01T00:00:00.000Z');
  if (outcome) applyProjectUpdate(project, { add: [{ kind: 'outcome', text: 'G1 ships' }] }, '2026-12-01T12:00:00.000Z');
  applyProjectUpdate(project, { change: [{ id: 'G1', status: 'done' }] }, '2026-12-02T00:00:00.000Z');
  project.changes = Array.from({ length: log }, (_, i) => `2026-12-01: change ${i} ${'x'.repeat(400)}`);
  const team = makeTeam('3110dd4c-0000-0000-0000-000000000000', { project });
  const store = teamStore(root, [team]);
  const folder = store.folder(team.id);
  mkdirSync(join(folder, 'reports'), { recursive: true });
  const report = (name: string, text: string) => {
    writeFileSync(join(folder, 'reports', name), text);
    utimesSync(join(folder, 'reports', name), new Date(NOW - 10 * DAY), new Date(NOW - 10 * DAY));
  };
  for (let i = 0; i < old; i++) report(`T-${i}-old.md`, 'about G1');
  for (let i = 0; i < live; i++) report(`T-${1000 + i}-live.md`, 'about G2');
  const woken: Array<{ team: string; text: string }> = [];
  const clock = { now: NOW };
  const check = new TidyCheck({ store, wake: async (id, text) => { woken.push({ team: id, text }); }, now: () => clock.now });
  return { team, store, folder, woken, clock, check, report };
}

describe('the weekly tidy check wakes an orchestrator only when it is over its limits (no model turn to look)', () => {
  test('a team over 100 reports that a tidy would shrink is woken once a week, with the reasons and what to run', async () => {
    const w = world(101, 0);
    expect(await w.check.run()).toBe(1);
    expect(w.woken).toHaveLength(1);
    expect(w.woken[0]!.text).toMatch(/^\[team tidy\] Weekly tidy check.*reports\/ holds 101 files.*101 reports of no active goal.*ateam project tidy/s);
    expect(existsSync(join(w.folder, TIDY_CHECK_FILE))).toBe(true);
    w.clock.now += 6 * DAY;
    expect(await w.check.run()).toBe(0);
    w.clock.now += 2 * DAY;
    expect(await w.check.run()).toBe(1);
    expect(w.woken).toHaveLength(2);
  });

  test('a small team, a team whose reports are all of an active goal, and one under its limits with reports to archive wake nobody, and are still checked only once a week', async () => {
    for (const [old, live] of [[5, 0], [0, 150], [30, 60], [0, 0]] as const) {
      const w = world(old, live);
      expect(await w.check.run()).toBe(0);
      expect(w.woken).toEqual([]);
      expect(existsSync(join(w.folder, TIDY_CHECK_FILE))).toBe(true);
    }
    const w = world(0, 150);
    await w.check.run();
    w.report('T-9000-old.md', 'about G1');
    w.clock.now += 3 * DAY;
    expect(await w.check.run()).toBe(0);
    expect(w.woken).toEqual([]);
  });

  test('101 reports of an active goal and a removable finished-goal outcome wake nobody: the tidy cannot shrink the over-limit area', async () => {
    const w = world(0, 101, true);
    expect(await w.check.run()).toBe(0);
    expect(w.woken).toEqual([]);
    const both = world(1, 100, true);
    expect(await both.check.run()).toBe(1);
  });

  test('an over-limit PROJECT.md whose only shrinkage is old log lines wakes nobody for an unrelated small cleanup, but does when a finished goal\'s notes leave it', async () => {
    const only = world(1, 0, false, 45);
    const project = only.store.get(only.team.id)!.project!;
    project.context = `## Background\n\n${'an active context line\n'.repeat(800)}`;
    only.store.update(only.team.id, team => { team.project = project; });
    expect(await only.check.run()).toBe(0);
    expect(only.woken).toEqual([]);
    const both = world(0, 0, true, 45);
    const big = both.store.get(both.team.id)!.project!;
    big.context = `## Background\n\n${'an active context line\n'.repeat(800)}\n## Spec G1 notes\n\n${'old notes of the finished goal\n'.repeat(100)}`;
    both.store.update(both.team.id, team => { team.project = big; });
    expect(await both.check.run()).toBe(1);
    expect(both.woken[0]!.text).toMatch(/PROJECT.md is/);
  });

  test('a change log at its cap of 50 lines does not make an unrelated small cleanup look like a shrink: the projection holds the log as it is', async () => {
    const w = world(1, 0, false, 50);
    const project = w.store.get(w.team.id)!.project!;
    project.context = `## Background\n\n${'an active context line\n'.repeat(800)}`;
    w.store.update(w.team.id, team => { team.project = project; });
    expect(await w.check.run()).toBe(0);
    expect(w.woken).toEqual([]);
  });

  test('a paused team is left for after its resume (no stamp), and a wake that fails is tried again at the next pass', async () => {
    const w = world(101, 0);
    pauseAlwaysOn(w.store, w.team.id, { by: 'user' });
    expect(await w.check.run()).toBe(0);
    expect(existsSync(join(w.folder, TIDY_CHECK_FILE))).toBe(false);
    const failing = world(101, 0);
    const logged: string[] = [];
    const broken = new TidyCheck({ store: failing.store, wake: async () => { throw new Error('no daemon'); }, now: () => NOW, log: m => logged.push(m) });
    expect(await broken.run()).toBe(0);
    expect(logged[0]).toMatch(/no daemon/);
    expect(existsSync(join(failing.folder, TIDY_CHECK_FILE))).toBe(false);
    expect(await failing.check.run()).toBe(1);
  });

  test('a team that is not always-on is never looked at', async () => {
    const w = world(101, 0);
    const plain = makeTeam('aaaa0000-0000-0000-0000-000000000000', {}, null);
    w.store.save(plain);
    expect(await w.check.run()).toBe(1);
    expect(existsSync(join(w.store.folder(plain.id), TIDY_CHECK_FILE))).toBe(false);
  });

  test('it is one of the timer jobs of every always-on orchestrator, looked at once an hour, a check a week', () => {
    const jobs = aooJobs({ budget: async () => 0, offline: async () => 0, catchUp: async () => 0, gate: async () => 0, tidy: async () => 7 });
    expect(jobs.map(job => job.name)).toEqual([...AOO_JOB_NAMES]);
    expect(jobs.find(job => job.name === 'project tidy check')).toMatchObject({ everyMs: TIDY_EVERY_MS });
    expect(TIDY_EVERY_MS).toBe(3_600_000);
    expect(TIDY_CHECK_EVERY_MS).toBe(7 * DAY);
  });
});
