// T-1750: attach judges the bridge by the plugin's record and the daemon log instead of saying "NOT CHECKED".
// (A leftover agent of an ended team is archived by `server/adopt/superseded.ts`, tested in its own file.)
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { adoptTeam, type AdoptDeps } from '../../server/adopt/adopt';
import { attachTeam, type AttachDeps } from '../../server/adopt/attach';
import { describeAttach } from '../../server/adopt/command';
import { teamIdForSession } from '../../server/adopt/ids';
import { type AdoptPaseo } from '../../server/adopt/paseo';
import type { ToolsRecord } from '../../server/autostart/watchdog';
import { projectDir } from '../../server/shared';
import { TeamStore } from '../../server/team/store';
import { FlowPaseo } from '../helpers/adoptFake';

const SES = 'ses_d842d08eaffeaYOKodiI8OaFPf';
const ID = teamIdForSession(SES);

let root: string;
let env: NodeJS.ProcessEnv;
let store: TeamStore;
let project: string;
let now: number;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'agent-teams-bridge-')));
  env = { AGENT_TEAMS_HOME: join(root, 'home') };
  store = new TeamStore(join(env.AGENT_TEAMS_HOME!, 'teams'));
  project = projectDir(ID, env);
  now = Date.parse('2026-12-15T00:00:00Z');
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const deps = (paseo: AdoptPaseo, directory: string, extra: Partial<AdoptDeps & AttachDeps> = {}) => ({
  readSession: async (id: string) => ({ id, directory }),
  connect: async () => paseo,
  store,
  scheduleActivation: () => undefined,
  now: () => new Date(now),
  timing: { sleep: async () => { now += 500; }, pollMs: 1, timeoutMs: 20 },
  ...extra,
}) as AdoptDeps & AttachDeps;

async function adopted(): Promise<FlowPaseo> {
  const paseo = new FlowPaseo();
  await adoptTeam(deps(paseo, join(root, 'elsewhere')), { sessionId: SES, env });
  await adoptTeam(deps(paseo, project), { sessionId: SES, env });
  paseo.calls.length = 0;
  return paseo;
}

describe('attach judges the bridge instead of "NOT CHECKED" (the fragile link, 4)', () => {
  const record = (at: number, tools = ['task_send', 'tell_user']): ToolsRecord => ({ agentId: 'ag_1', at: new Date(at).toISOString(), tools });

  test('tools handed out after the reopen and no failure logged since: the check passes and says when', async () => {
    const paseo = await adopted();
    const out = await attachTeam(deps(paseo, project, { readBridge: () => ({ record: record(now + 1_000) }) }), { sessionId: SES });
    const bridge = out.checks.find(c => c.name.includes('bridge'))!;
    expect(bridge).toMatchObject({ ok: true });
    expect(bridge.notChecked).toBeUndefined();
    expect(bridge.detail).toContain('no bridge failure since');
    expect(describeAttach(out)).not.toMatch(/NOT CHECKED/);
    expect(out.ok).toBe(true);
  });

  test('a bridge failure logged after the tools were handed out fails the check and says how to reopen', async () => {
    const paseo = await adopted();
    const out = await attachTeam(deps(paseo, project, { readBridge: () => ({ record: record(now + 1_000), failedAt: now + 5_000 }) }), { sessionId: SES });
    const bridge = out.checks.find(c => c.name.includes('bridge'))!;
    expect(bridge.ok).toBe(false);
    expect(bridge.detail).toMatch(/lost its paseo_\* tools.*paseo agent reload ag_1/);
    expect(out.ok).toBe(false);
  });

  test('no record of tools (the plugin did not open the session) fails the check, naming the plugin', async () => {
    const paseo = await adopted();
    const out = await attachTeam(deps(paseo, project, { readBridge: () => ({}), bridgeWaitMs: 1_000 }), { sessionId: SES });
    expect(out.checks.find(c => c.name.includes('bridge'))).toMatchObject({ ok: false, detail: expect.stringContaining('no record of handing tools') });
  });

  test('a record older than the reopen is waited for, and when it never changes the check fails', async () => {
    const paseo = await adopted();
    let reads = 0;
    const out = await attachTeam(deps(paseo, project, { bridgeWaitMs: 2_000, readBridge: () => { reads++; return { record: record(now - 60_000) }; } }), { sessionId: SES });
    expect(reads).toBeGreaterThan(1);
    expect(out.checks.find(c => c.name.includes('bridge'))).toMatchObject({ ok: false, detail: expect.stringContaining('before this attach reopened the session') });
  });

  test('a record that turns up during the wait passes', async () => {
    const paseo = await adopted();
    let reads = 0;
    const out = await attachTeam(deps(paseo, project, { readBridge: () => ({ record: reads++ < 2 ? record(now - 60_000) : record(now + 2_000) }) }), { sessionId: SES });
    expect(out.checks.find(c => c.name.includes('bridge'))).toMatchObject({ ok: true });
    expect(reads).toBe(3);
  });

  test('a busy orchestrator (reload scheduled) says the check waits for a second attach, and is not a failure', async () => {
    const paseo = await adopted();
    paseo.agents.get('ag_1')!.status = 'running';
    const out = await attachTeam(deps(paseo, project, { readBridge: () => ({}) }), { sessionId: SES });
    expect(out.action).toBe('reload-scheduled');
    expect(out.checks.find(c => c.name.includes('bridge'))?.notChecked).toMatch(/running a turn.*ateam team attach .* again/);
    expect(out.ok).toBe(true);
  });

  test('without the readers the bridge is still reported as not checked, with how to check it', async () => {
    const paseo = await adopted();
    const out = await attachTeam(deps(paseo, project), { sessionId: SES });
    expect(out.checks.find(c => c.name.includes('bridge'))?.notChecked).toMatch(/list its paseo_\* tools/);
  });
});
