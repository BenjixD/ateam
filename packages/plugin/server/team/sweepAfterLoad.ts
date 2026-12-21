// Requests a member raised while the plugin was stopped (a reload) wait for the user, and a reload with nothing else happening gives the plugin no
// hook and so no client. Here the plugin connects to the daemon itself a few seconds after it loaded, decides what waits (PermissionPolicy.sweep),
// and lets go. A second pass later catches a daemon that was still swapping plugins at the first; a pass that finds nothing costs one refresh per member.
import type { PaseoApi } from '@getpaseo/client';

export const SWEEP_AFTER_LOAD_MS: readonly number[] = [5_000, 30_000];

export interface SweepAfterLoadDeps {
  /** A client of the daemon and how to close it. */
  connect: () => Promise<{ paseo: PaseoApi; close: () => Promise<unknown> }>;
  /** The decision of what waits: `PermissionPolicy.sweep` over the teams on this machine. */
  sweep: (paseo: PaseoApi) => Promise<number>;
  log?: (message: string) => void;
}

/** One pass: connect, sweep, close. A daemon that cannot be reached, or a sweep that fails, is logged and is not an error. Returns how many requests it looked at. */
export async function sweepOverDaemon(deps: SweepAfterLoadDeps): Promise<number> {
  let client: Awaited<ReturnType<SweepAfterLoadDeps['connect']>> | undefined;
  try {
    client = await deps.connect();
    return await deps.sweep(client.paseo);
  } catch (error) {
    deps.log?.(`could not re-check the permission requests that waited during the reload: ${(error as Error).message}`);
    return 0;
  } finally {
    await client?.close().catch(() => undefined);
  }
}

/** Schedules the passes (`delays`, ms after now); the timers do not keep the process alive. Returns a function that cancels the ones not yet run. */
export function scheduleSweepAfterLoad(deps: SweepAfterLoadDeps, delays: readonly number[] = SWEEP_AFTER_LOAD_MS): () => void {
  const handles = delays.map(ms => setTimeout(() => void sweepOverDaemon(deps), ms));
  for (const handle of handles) handle.unref();
  return () => { for (const handle of handles) clearTimeout(handle); };
}
