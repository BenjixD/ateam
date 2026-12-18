// The timers of the always-on support (the daily budget guard, the PR gate): armed only while something always-on exists on this machine (an
// installed definition, or a team marked with `aoo enable`), and taken down again when the last one goes. On a machine without any, the
// plugin has no timer of this kind at all. `ensure` is cheap and throttled; the plugin calls it when it loads and on its busiest hooks.
export interface RuntimeJob {
  name: string;
  firstMs: number;
  everyMs: number;
  run: () => Promise<unknown>;
}

export interface RuntimeDeps {
  /** Whether anything always-on exists here. */
  active: () => boolean;
  jobs: RuntimeJob[];
  /** A job's failure goes here (the job's name and the error). */
  onError?: (name: string, error: unknown) => void;
  now?: () => number;
  /** The least time between two looks at `active` (default one minute). */
  recheckMs?: number;
}

interface Armed {
  first: ReturnType<typeof setTimeout>;
  every: ReturnType<typeof setInterval>;
}

export class AooRuntime {
  private armed: Armed[] = [];
  private on = false;
  private checkedAt = Number.NEGATIVE_INFINITY;

  constructor(private readonly deps: RuntimeDeps) {}

  get running(): boolean {
    return this.on;
  }

  /** Arms the timers when something always-on exists and they are not armed, takes them down when nothing does. `force` skips the throttle. */
  ensure(force = false): void {
    const now = (this.deps.now ?? Date.now)();
    if (!force && now - this.checkedAt < (this.deps.recheckMs ?? 60_000)) return;
    this.checkedAt = now;
    let active = false;
    try {
      active = this.deps.active();
    } catch (error) {
      this.deps.onError?.('always-on check', error);
    }
    if (active && !this.running) this.arm();
    else if (!active && this.running) this.disarm();
  }

  private arm(): void {
    this.on = true;
    this.armed = this.deps.jobs.map(job => {
      const run = () => void job.run().catch(error => this.deps.onError?.(job.name, error));
      const first = setTimeout(run, job.firstMs);
      const every = setInterval(run, job.everyMs);
      first.unref();
      every.unref();
      return { first, every };
    });
  }

  private disarm(): void {
    for (const timers of this.armed) {
      clearTimeout(timers.first);
      clearInterval(timers.every);
    }
    this.armed = [];
    this.on = false;
  }

  stop(): void {
    this.disarm();
  }
}
