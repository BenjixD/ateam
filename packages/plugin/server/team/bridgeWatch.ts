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

  /** Whether a pass has anything to do: a team that lost its tools, an outage still open, or a leftover agent to archive. Reads files only, so a quiet machine costs no connection. */
  needsLook(): boolean {
    if (this.outages.size) return true;
    const failedAt = this.deps.failedAt();
    const read = this.deps.readTools ?? readToolsRecord;
    const teams = this.deps.store.list();
    const stale = teams.some(t => {
      const orchestrator = !t.endedAt ? orchestratorOf(t) : undefined;
      return orchestrator !== undefined && bridgeVerdict(read(this.deps.store.folder(t.id)), orchestrator.agentId, failedAt).state === 'stale';
    });
    return stale || this.leftovers(teams).length > 0;
  }

  private leftovers(teams: Team[]): Array<{ ended: Team; holder: Team }> {
    const out: Array<{ ended: Team; holder: Team }> = [];
    for (const ended of teams.filter(t => t.endedAt && t.orchestrator && !this.swept.has(t.orchestrator.agentId))) {
      const holder = teams.find(t => !t.endedAt && t.orchestrator?.sessionId === ended.orchestrator!.sessionId && t.orchestrator.agentId !== ended.orchestrator!.agentId);
      if (holder) out.push({ ended, holder });
    }
    return out;
  }

  /** One pass over the running teams. Never throws for one team's trouble; returns what it did, one line each. */
  async scan(paseo: PaseoApi): Promise<string[]> {
    const did: string[] = [];
    const failedAt = this.deps.failedAt();
    const backoff = this.deps.backoffMs ?? BRIDGE_BACKOFF_MS;
    const read = this.deps.readTools ?? readToolsRecord;
    for (const team of this.deps.store.list().filter(t => !t.endedAt)) {
      const orchestrator = orchestratorOf(team);
      if (!orchestrator) continue;
      try {
        const outage = this.outages.get(team.id);
        // An outage is judged by its own failure too: the log may no longer show it (it scrolled out), which is no sign the tools are back.
        const verdict = bridgeVerdict(read(this.deps.store.folder(team.id)), orchestrator.agentId, Math.max(failedAt ?? 0, outage?.failedAt ?? 0) || undefined);
        if (verdict.state !== 'stale') {
          if (outage && verdict.state === 'bound') {
            this.outages.delete(team.id);
            if (outage.attempts > 0 && !outage.gaveUp) did.push(await this.restored(team.id, team.name, outage));
          }
          continue;
        }
        let current = outage;
        if (!current || current.failedAt !== verdict.failedAt) {
          current = { failedAt: verdict.failedAt, attempts: 0, nextAt: verdict.failedAt + (backoff[0] ?? 0) };
          this.outages.set(team.id, current);
          this.log(`${team.name}: the tool bridge failed at ${new Date(verdict.failedAt).toISOString()}, after the tools were handed out at ${new Date(verdict.handedAt).toISOString()}; its orchestrator has lost its paseo_* tools`);
        }
        if (current.gaveUp || this.now() < current.nextAt) continue;
        const ref = paseo.agents.ref(orchestrator.agentId);
        await ref.refresh();
        if (ref.archivedAt) {
          this.outages.delete(team.id);
          continue;
        }
        // Reopening ends a turn: not while one runs, and a wait for it is no try.
        if (BUSY.has(String(ref.status))) {
          current.nextAt = this.now() + BUSY_RECHECK_MS;
          continue;
        }
        if (current.attempts >= backoff.length) {
          current.gaveUp = true;
          did.push(await this.gaveUp(team.id, team.name, current));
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
    const line = `The Paseo tool bridge lost the orchestrator's tools at ${new Date(outage.failedAt).toISOString()}; the plugin reopened it (${outage.attempts} ${outage.attempts === 1 ? 'try' : 'tries'}) and its team tools are back. Nothing to do.`;
    await this.tell(teamId, name, `${name}: the orchestrator's tools are back`, line);
    return `${name}: restored after ${outage.attempts}`;
  }

  private async gaveUp(teamId: string, name: string, outage: Outage): Promise<string> {
    const line = `The Paseo tool bridge lost the orchestrator's tools at ${new Date(outage.failedAt).toISOString()} and ${outage.attempts} reopens did not bring them back${outage.lastError ? ` (last error: ${outage.lastError.slice(0, 200)})` : ''}. Run \`ateam team attach ${teamId}\` (it reopens the session and checks the bridge), or open the orchestrator's session. The plugin tries again only after the next bridge failure.`;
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
  async sweepSuperseded(paseo: PaseoApi): Promise<string[]> {
    const done: string[] = [];
    for (const { ended, holder } of this.leftovers(this.deps.store.list())) {
      const old = ended.orchestrator!;
      try {
        const ref = paseo.agents.ref(old.agentId);
        await ref.refresh();
        if (ref.archivedAt) {
          this.swept.add(old.agentId);
          continue;
        }
        if (BUSY.has(String(ref.status))) continue;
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
  }
}
