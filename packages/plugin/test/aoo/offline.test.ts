import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { ALIVE_FILE, OFFLINE_NOTICE_AFTER_MS, OfflineNotice, spanText } from '../../server/aoo/offline';
import { sleepMinutes, sleepWarning } from '../../server/aoo/sleep';
import { CATCH_UP_FILE } from '../../server/inbox/scheduleCatchUp';
import { pauseAlwaysOn } from '../../server/team/alwaysOn';
import { fakeExec, makeTeam, NOW, ok, teamStore, tmp } from '../inbox/helpers';

const stamp = (folder: string, at: number | undefined) => {
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, ALIVE_FILE), JSON.stringify(at === undefined ? {} : { aliveAt: new Date(at).toISOString() }));
};
const world = () => {
  const team = makeTeam('3110dd4c-0000-0000-0000-000000000000');
  const store = teamStore(tmp('catchup'), [team]);
  const told: Array<{ team: string; kind: string; title: string; text?: string }> = [];
  const clock = { now: NOW };
  const notice = new OfflineNotice({ store, teller: { tell: async input => { told.push(input as never); return { written: true as const, entry: input as never }; } }, now: () => clock.now });
  return { team, store, told, clock, notice, folder: store.folder(team.id) };
};

describe('an always-on team says when it is back after being off (G7)', () => {
  test('a gap of five days is told once, with how long and what to do; the next pass of the same gap is not told again', async () => {
    const w = world();
    stamp(w.folder, NOW - 5 * 24 * 3_600_000);
    expect(await w.notice.run()).toBe(1);
    expect(await w.notice.run()).toBe(0);
    expect(w.told).toHaveLength(1);
    expect(w.told[0]).toMatchObject({ team: w.team.id, kind: 'offline', title: `${w.team.name} is back after 5 days` });
    expect(w.told[0]!.text).toMatch(/caffeinate/);
  });

  test('a short gap, no stamp, an unreadable file and a paused team tell nothing; a second gap is told again', async () => {
    const w = world();
    stamp(w.folder, NOW - OFFLINE_NOTICE_AFTER_MS + 60_000);
    expect(await w.notice.run()).toBe(0);
    stamp(w.folder, undefined);
    expect(await w.notice.run()).toBe(0);
    writeFileSync(join(w.folder, ALIVE_FILE), 'not json');
    expect(await w.notice.run()).toBe(0);
    stamp(w.folder, NOW - 3 * 3_600_000);
    pauseAlwaysOn(w.store, w.team.id, { by: 'user' });
    expect(await w.notice.run()).toBe(0);
    expect(w.told).toEqual([]);
    const again = world();
    stamp(again.folder, NOW - 3 * 3_600_000);
    await again.notice.run();
    stamp(again.folder, NOW - 40 * 60_000);
    await again.notice.run();
    expect(again.told.map(t => t.title)).toEqual([expect.stringContaining('3 hours'), expect.stringContaining('40 minutes')]);
  });

  test('a stale schedule catch-up stamp is no gap: only the plugin\'s own stamp counts, and every pass renews it', async () => {
    const w = world();
    mkdirSync(w.folder, { recursive: true });
    writeFileSync(join(w.folder, CATCH_UP_FILE), JSON.stringify({ schedules: [], aliveAt: new Date(NOW - 5 * 24 * 3_600_000).toISOString() }));
    expect(await w.notice.run()).toBe(0);
    w.clock.now = NOW + 10 * 60_000;
    expect(await w.notice.run()).toBe(0);
    expect(JSON.parse(readFileSync(join(w.folder, ALIVE_FILE), 'utf8')).aliveAt).toBe(new Date(NOW + 10 * 60_000).toISOString());
    w.clock.now = NOW + 10 * 60_000 + 2 * 3_600_000;
    expect(await w.notice.run()).toBe(1);
    expect(w.told[0]!.title).toBe(`${w.team.name} is back after 2 hours`);
  });

  test('spans read in minutes, hours and days', () => {
    expect([spanText(40 * 60_000), spanText(5 * 3_600_000), spanText(3 * 24 * 3_600_000)]).toEqual(['40 minutes', '5 hours', '3 days']);
  });
});

describe('aoo install warns when the Mac sleeps (G7)', () => {
  const pmset = (sleep: number) => `System-wide power settings:\nCurrently in use:\n standby 1\n sleep ${sleep} (sleep prevented by powerd)\n displaysleep 10\n`;
  test('reads the idle sleep minutes and warns only when they are not zero, only on macOS', async () => {
    expect(sleepMinutes(pmset(1))).toBe(1);
    expect(sleepMinutes('displaysleep 10')).toBeUndefined();
    const run = (text: string) => fakeExec(() => ok(text)).exec;
    expect(await sleepWarning(run(pmset(1)), 'darwin')).toMatch(/set to sleep after 1 minute idle.*pmset -a sleep 0.*caffeinate/);
    expect(await sleepWarning(run(pmset(0)), 'darwin')).toBeUndefined();
    expect(await sleepWarning(run(pmset(1)), 'linux')).toBeUndefined();
    expect(await sleepWarning(async () => { throw new Error('no pmset'); }, 'darwin')).toBeUndefined();
  });
});
