// An orchestrator whose `paseo_*` tools have gone because Paseo's tool bridge lost its binding, found and reopened without the user.
//
// The failure (Paseo 0.21.5, OpenCode): the OpenCode event stream stalls, Paseo's reconnect POSTs `/api/rpc/paseo.bridge/bind`, OpenCode answers
// HTTP 400, and the daemon logs "OpenCode reconnect reconciliation failed ... Cannot connect the Paseo tool bridge". The session then has no
// team tools until it is reopened, and nothing tells the user: the plugin's record of the tools it handed out is written when the session
// opens and still says they are there (`bridgeLog.ts` sets the record against the log). The orchestrator's next message is then answered
// by a session that "lost its team tools" (the user's words), or not answered at all.
//
// This watch, run every few minutes with the model-catalog scan, compares each running team's record with the last bridge failure. A
// failure newer than the record means the tools are gone. The only way to bind a session again that Paseo gives a plugin is to reopen it
// (`agent reload`: the open hook hands the tools again, the bridge binds again), so the bind is retried that way, with a wait that grows
// (1, 2, 5, 15 minutes: the first wait lets Paseo's own reconnect try again first), and only on an agent that is not running a turn.
// A reopen that works writes a new record, which ends the outage. One notice per outage: the tools are back, or they could not be
// brought back after the last try (then the tries stop until the log shows a new failure). No loop: tries are counted per outage.
import type { PaseoApi } from '@getpaseo/client';
import type { ToolsRecord } from '../autostart/watchdog';
import { readToolsRecord } from '../autostart/watchdog';
import type { Teller } from '../inbox/tell';
import { orchestratorOf } from '../model';
import { bridgeVerdict } from './bridgeLog';
import type { Team } from '../model';
import type { TeamStore } from './store';

/** The wait before each try, from the failure (the first) and from the try before (the rest). After the last try the watch gives up and tells. */
export const BRIDGE_BACKOFF_MS = [60_000, 2 * 60_000, 5 * 60_000, 15 * 60_000];
/** An orchestrator that is running a turn is not reopened; it is looked at again this soon. */
const BUSY_RECHECK_MS = 30_000;
/** A leftover that is running a turn is looked at again this soon. */
const SWEEP_RECHECK_MS = 5 * 60_000;
const BUSY = new Set(['running', 'initializing']);

export interface BridgeWatchDeps {
  store: TeamStore;
  /** When the daemon log last said the bridge could not connect (epoch ms). */
  failedAt: () => number | undefined;
  readTools?: (folder: string) => ToolsRecord | undefined;
  teller?: Pick<Teller, 'tell'>;
  backoffMs?: number[];
  log?: (message: string) => void;
  now?: () => number;
}

/** A client, or how to open one: opened only when a pass needs Paseo. */
export type PaseoSource = PaseoApi | (() => Promise<PaseoApi>);

interface Outage {
  failedAt: number;
  attempts: number;
  nextAt: number;
  lastError?: string;
  gaveUp?: boolean;
}

export class BridgeWatch {
  private readonly outages = new Map<string, Outage>();
  /** Leftover agents already archived or refused by the sweep, so a refusal is logged once. */
  private readonly swept = new Set<string>();
  /** A leftover that was busy: not looked at again before this time (epoch ms). */
  private readonly sweepAt = new Map<string, number>();
  private scanning = false;
  private sweeping = false;

  constructor(private readonly deps: BridgeWatchDeps) {}

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  private log(message: string): void {
    this.deps.log?.(`bridge watch: ${message}`);
  }

  /** The teams currently in an outage, for the tests and the log. */
  outageOf(teamId: string): Readonly<Outage> | undefined {
    return this.outages.get(teamId);
  }

  /** The live teams that have an orchestrator. */
  private live(): Array<{ team: Team; agentId: string }> {
    return this.deps.store.list().filter(t => !t.endedAt).flatMap(team => {
      const orchestrator = orchestratorOf(team);
      return orchestrator ? [{ team, agentId: orchestrator.agentId }] : [];
    });
  }

  private leftovers(teams: Team[]): Array<{ ended: Team; holder: Team }> {
    const out: Array<{ ended: Team; holder: Team }> = [];
    for (const ended of teams.filter(t => t.endedAt && t.orchestrator && !this.swept.has(t.orchestrator.agentId) && (this.sweepAt.get(t.orchestrator.agentId) ?? 0) <= this.now())) {
      const old = ended.orchestrator!;
      // A live team that names the same agent owns it: never a leftover.
      if (teams.some(t => !t.endedAt && orchestratorOf(t)?.agentId === old.agentId)) continue;
      const holder = teams.find(t => !t.endedAt && t.orchestrator?.sessionId === old.sessionId && t.orchestrator.agentId !== old.agentId);
      if (holder) out.push({ ended, holder });
    }
    return out;
  }

  /**
   * One pass over the running teams, from files only: which outages begin, go on or end, and which notices are due. Paseo is asked for (`paseo`,
   * opened on the first need) only for a team whose next try is due and for a leftover to archive, so a quiet or waiting machine opens no
   * connection. Never throws for one team's trouble; returns what it did, one line each. Passes do not overlap.
   */
  async scan(paseo: PaseoSource): Promise<string[]> {
    if (this.scanning) return [];
    this.scanning = true;
    try {
      return await this.pass(paseo);
    } finally {
      this.scanning = false;
    }
  }

  private async pass(source: PaseoSource): Promise<string[]> {
    const did: string[] = [];
    const failedAt = this.deps.failedAt();
    const backoff = this.deps.backoffMs ?? BRIDGE_BACKOFF_MS;
    const read = this.deps.readTools ?? readToolsRecord;
    let api: PaseoApi | undefined;
    const client = async (): Promise<PaseoApi> => (api ??= typeof source === 'function' ? await source() : source);
    const live = this.live();
    for (const id of [...this.outages.keys()]) if (!live.some(l => l.team.id === id)) this.outages.delete(id);
    for (const { team, agentId } of live) {
      try {
        const outage = this.outages.get(team.id);
        // An outage is judged by the newest failure it has seen too: the log may no longer show it (it scrolled out), which is no sign the tools are back.
        const verdict = bridgeVerdict(read(this.deps.store.folder(team.id)), agentId, Math.max(failedAt ?? 0, outage?.failedAt ?? 0) || undefined);
        if (verdict.state !== 'stale') {
          if (outage && verdict.state === 'bound') {
            this.outages.delete(team.id);
            if (outage.attempts > 0 && !outage.gaveUp) did.push(await this.restored(team.id, team.name, outage));
          }
          continue;
        }
        let current = outage;
        if (!current) {
          current = { failedAt: verdict.failedAt, attempts: 0, nextAt: verdict.failedAt + (backoff[0] ?? 0) };
          this.outages.set(team.id, current);
          this.log(`${team.name}: the daemon log shows the tool bridge failing at ${new Date(verdict.failedAt).toISOString()}, after the tools were handed out at ${new Date(verdict.handedAt).toISOString()} (the line names no session, so any orchestrator may have lost its paseo_* tools)`);
        } else if (verdict.failedAt > current.failedAt) {
          // Another failure line while the tools are still not back is the same outage: the tries already made still count.
          current.failedAt = verdict.failedAt;
        }
        if (current.gaveUp || this.now() < current.nextAt) continue;
        // The last try has had its wait and the tools are still old: settled from the files alone, with no call to Paseo that could fail or be busy.
        if (current.attempts >= backoff.length) {
          current.gaveUp = true;
          did.push(await this.gaveUp(team.id, team.name, current));
          continue;
        }
        const ref = (await client()).agents.ref(agentId);
        await ref.refresh();
        if (ref.archivedAt) {
          current.gaveUp = true;
          this.log(`${team.name}: the orchestrator agent is archived; not reopened`);
          continue;
        }
        // Reopening ends a turn: not while one runs, and a wait for it is no try.
        if (BUSY.has(String(ref.status))) {
          current.nextAt = this.now() + BUSY_RECHECK_MS;
          continue;
        }
        current.attempts++;
        current.nextAt = this.now() + (backoff[current.attempts] ?? backoff[backoff.length - 1] ?? 0);
        try {
          await ref.reload();
          this.log(`${team.name}: reopened the orchestrator (try ${current.attempts} of ${backoff.length}) to bind the bridge again`);
          did.push(`${team.name}: reopened try ${current.attempts}`);
        } catch (error) {
          current.lastError = (error as Error).message;
          this.log(`${team.name}: reopening the orchestrator failed (try ${current.attempts} of ${backoff.length}): ${current.lastError}`);
          did.push(`${team.name}: reopen failed, try ${current.attempts}`);
        }
      } catch (error) {
        this.log(`${team.name}: ${(error as Error).message}`);
      }
    }
    return did;
  }

  private async restored(teamId: string, name: string, outage: Outage): Promise<string> {
    const line = `The Paseo daemon logged a tool bridge failure at ${new Date(outage.failedAt).toISOString()} (it names no session) and the orchestrator's tools were older than that; the plugin reopened it (${outage.attempts} ${outage.attempts === 1 ? 'try' : 'tries'}) and its team tools are back. Nothing to do.`;
    await this.tell(teamId, name, `${name}: the orchestrator's tools are back`, line);
    return `${name}: restored after ${outage.attempts}`;
  }

  private async gaveUp(teamId: string, name: string, outage: Outage): Promise<string> {
    const line = `The Paseo daemon logged a tool bridge failure at ${new Date(outage.failedAt).toISOString()} (it names no session); the orchestrator's tools were older than that and ${outage.attempts} reopens did not bring them back${outage.lastError ? ` (last error: ${outage.lastError.slice(0, 200)})` : ''}. Run \`ateam team attach ${teamId}\` (it reopens the session and checks the bridge), or open the orchestrator's session. The plugin tries again only after the orchestrator's tools have been handed out again (after attach) and the bridge fails once more.`;
    await this.tell(teamId, name, `${name}: the orchestrator has no team tools`, line);
    return `${name}: gave up after ${outage.attempts}`;
  }

  private async tell(team: string, name: string, title: string, text: string): Promise<void> {
    try {
      await this.deps.teller?.tell({ team, name, kind: 'notice', title, text });
    } catch (error) {
      this.log(`notice for ${name} failed: ${(error as Error).message}`);
    }
  }

  /**
   * A session a live team holds while an ENDED team's orchestrator agent is still active on it (an adopt over the same session, or a team
   * that ended without its agent archived): team.json names the leftover, so it is archived. Attach and adopt do the same on demand.
   */
  async sweepSuperseded(source: PaseoSource): Promise<string[]> {
    if (this.sweeping) return [];
    this.sweeping = true;
    try {
      const done: string[] = [];
      let api: PaseoApi | undefined;
      for (const { ended, holder } of this.leftovers(this.deps.store.list())) {
        const old = ended.orchestrator!;
        try {
          api ??= typeof source === 'function' ? await source() : source;
          const ref = api.agents.ref(old.agentId);
          await ref.refresh();
          if (ref.archivedAt) {
            this.swept.add(old.agentId);
            continue;
          }
          // The proof, checked on what Paseo says now: it is on the session the ended team left it on, and no live team has taken it since.
          if (ref.runtimeInfo?.sessionId !== old.sessionId || this.deps.store.list().some(t => !t.endedAt && orchestratorOf(t)?.agentId === old.agentId)) {
            this.swept.add(old.agentId);
            continue;
          }
          if (BUSY.has(String(ref.status))) {
            this.sweepAt.set(old.agentId, this.now() + SWEEP_RECHECK_MS);
            continue;
          }
          await ref.archive();
          this.swept.add(old.agentId);
          this.log(`archived ${old.agentId}, the orchestrator agent the ended team ${ended.name} left on session ${old.sessionId}, which ${holder.name} holds now`);
          done.push(old.agentId);
        } catch (error) {
          this.swept.add(old.agentId);
          this.log(`could not archive ${old.agentId} (left by the ended team ${ended.name}; not tried again until the plugin reloads): ${(error as Error).message}`);
        }
      }
      return done;
    } finally {
      this.sweeping = false;
    }
  }
}
