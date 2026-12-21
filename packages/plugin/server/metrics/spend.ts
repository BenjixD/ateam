// What a team's turns cost, split by what started them, and how sure the figure is. Read from the team's metrics.jsonl (the journal
// the plugin appends a line to for each turn); used by the budget guard, `agent-teams aoo status` and the team's idle-cost script.
//
// Trigger: what started a turn. `user` typed it; `task` is a prompt the plugin or another agent sent (a task, an update, a note);
// `schedule` a Paseo schedule fired; `event` something nobody typed started it (a change-request subscription, a gate, a heartbeat);
// `plugin-restart` the plugin restarted or replaced the agent and sent its work again; `compaction` the plugin compacted the session at idle (G7);
// `unknown` the plugin could not tell.
// A `task` turn carries `origin`: whether the chain of tasks behind it began with a turn nobody asked for (`autonomous`) or one the user typed (`asked`, also when absent); a task turn from an autonomous root counts as autonomous, so a schedule cannot fan out unbudgeted work through its tasks.
// Autonomous = what runs with nobody asking: schedule, event, plugin-restart, compaction (and unknown, which is counted so that a turn the plugin
// could not read is never a hole in the cap). A line written before turns were tagged has no trigger: it is `untagged`, and is not
// counted as autonomous (it cannot be shown to be).
//
// Cost: the provider's own `tokens.cost` when it reports one; else an estimate from the tokens at a rate the user gave
// (`estCost`, see pricing.ts); else nothing, and the turn is UNPRICED: the total is then a lower bound.
/** `YYYY-MM-DD` in the local time zone. */
export function localDay(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

export type Trigger = 'user' | 'task' | 'schedule' | 'event' | 'plugin-restart' | 'compaction' | 'unknown';

export const TRIGGERS: readonly Trigger[] = ['user', 'task', 'schedule', 'event', 'plugin-restart', 'compaction', 'unknown'];

/** What the daily budget counts: every turn (the default), or only the turns nobody asked for. */
export type BudgetCounts = 'autonomous' | 'all';

export const DEFAULT_BUDGET_COUNTS: BudgetCounts = 'all';

export const isAutonomous = (trigger: Trigger | undefined): boolean => trigger === 'schedule' || trigger === 'event' || trigger === 'plugin-restart' || trigger === 'compaction' || trigger === 'unknown';

export interface SpendFigures {
  /** Dollars of turns nobody asked for (schedule, event, plugin-restart, compaction, unknown). */
  autonomousUsd: number;
  /** Dollars of turns the user (or an agent's task) asked for. */
  askedUsd: number;
  /** Dollars of turns written before they were tagged: in neither figure above. */
  untaggedUsd: number;
  /** Of the dollars above: how much is an estimate from tokens at a rate the user gave. */
  estimatedUsd: number;
  /** Of the autonomous dollars: what the idle compactions cost (G7), and how many ran and how many of those failed or timed out (their calls are paid for all the same). */
  compactionUsd: number;
  compactions: number;
  compactionsFailed: number;
  turns: number;
  /** Turns with no price at all (no cost, no rate, or no tokens): every figure is a lower bound by them. */
  unpricedTurns: number;
  /** Who those turns were of (member labels), most unpriced turns first: the members whose provider reports no cost and that have no rate. */
  unpricedLabels: string[];
}

export const emptyFigures = (): SpendFigures => ({ autonomousUsd: 0, askedUsd: 0, untaggedUsd: 0, estimatedUsd: 0, compactionUsd: 0, compactions: 0, compactionsFailed: 0, turns: 0, unpricedTurns: 0, unpricedLabels: [] });

export interface SpendWindow {
  /** A local day, YYYY-MM-DD. */
  day?: string;
  /** Turns from this instant on (ISO 8601). */
  since?: string;
  /** Turns before this instant (ISO 8601). */
  until?: string;
}

interface Line {
  k?: string;
  key?: string;
  at?: string;
  label?: string;
  trigger?: string;
  origin?: string;
  estCost?: unknown;
  tokens?: Record<string, unknown>;
  compaction?: string;
  topUp?: boolean;
}

const TOKEN_KINDS = ['input', 'output', 'reasoning', 'cacheRead', 'cacheWrite'] as const;

const finite = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);

/** The dollars of one turn line, and whether they were estimated; absent: the turn has no price. */
export function priceOf(line: { estCost?: unknown; tokens?: { cost?: unknown } }): { usd: number; estimated: boolean } | undefined {
  const reported = line.tokens?.cost;
  if (finite(reported) && reported > 0) return { usd: reported, estimated: false };
  if (finite(line.estCost) && line.estCost > 0) return { usd: line.estCost, estimated: true };
  return undefined;
}

/** Folds the turns of the journal (each turn once) that fall in the window. */
export function spendOf(metricsText: string, window: SpendWindow = {}): SpendFigures {
  const from = window.since ? Date.parse(window.since) : Number.NaN;
  const until = window.until ? Date.parse(window.until) : Number.NaN;
  const seen = new Set<string>();
  const out = emptyFigures();
  const unpriced = new Map<string, number>();
  for (const text of metricsText.split('\n')) {
    if (!text.includes('"turn"')) continue;
    let line: Line;
    try { line = JSON.parse(text); } catch { continue; }
    if (line?.k !== 'turn' || typeof line.key !== 'string' || typeof line.at !== 'string' || seen.has(line.key)) continue;
    seen.add(line.key);
    const at = Date.parse(line.at);
    if (!Number.isFinite(at)) continue;
    if (window.day && localDay(at) !== window.day) continue;
    if (Number.isFinite(from) && at < from) continue;
    if (Number.isFinite(until) && at >= until) continue;
    out.turns++;
    const price = priceOf(line);
    if (line.trigger === 'compaction') {
      // A top-up line adds what a compaction used after its first line was written: dollars, not another compaction.
      if (!line.topUp) {
        out.compactions++;
        if (line.compaction === 'failed' || line.compaction === 'timeout') out.compactionsFailed++;
      }
      if (price) out.compactionUsd += price.usd;
    }
    // A turn that measured no tokens at all cost nothing; one with tokens and no price, or that could not be measured, is a gap.
    if (!price && line.tokens && TOKEN_KINDS.every(kind => !(Number(line.tokens![kind]) > 0))) continue;
    if (!price) { out.unpricedTurns++; unpriced.set(line.label ?? '?', (unpriced.get(line.label ?? '?') ?? 0) + 1); continue; }
    if (price.estimated) out.estimatedUsd += price.usd;
    const trigger = TRIGGERS.find(t => t === line.trigger);
    if (!trigger) out.untaggedUsd += price.usd;
    // A task turn is for whoever started the chain of tasks behind it (a schedule or event at the root: nobody asked).
    else if (isAutonomous(trigger) || (trigger === 'task' && line.origin === 'autonomous')) out.autonomousUsd += price.usd;
    else out.askedUsd += price.usd;
  }
  out.unpricedLabels = [...unpriced].sort((a, b) => b[1] - a[1]).map(([label]) => label);
  return out;
}

/** What the daily budget counts, by the team's setting: the autonomous dollars, or all of them (the untagged ones too). */
export const countedUsd = (figures: SpendFigures, counts: BudgetCounts): number =>
  counts === 'all' ? figures.autonomousUsd + figures.askedUsd + figures.untaggedUsd : figures.autonomousUsd;

const usd = (value: number) => `$${value.toFixed(2)}`;

/** One line for `aoo status` and the budget note: `autonomous $0.00, asked $8.53 (lower bound: 8 turns without a price)`. */
export function describeSpend(figures: SpendFigures, options: { compactionsApart?: boolean } = {}): string {
  const parts = [`autonomous ${usd(figures.autonomousUsd)}`, `asked ${usd(figures.askedUsd)}`];
  if (figures.untaggedUsd > 0) parts.push(`untagged ${usd(figures.untaggedUsd)}`);
  const notes: string[] = [];
  if (figures.compactions > 0 && !options.compactionsApart) notes.push(`${figures.compactions} idle compaction${figures.compactions === 1 ? '' : 's'} cost ${usd(figures.compactionUsd)}, in the autonomous figure${figures.compactionsFailed ? `; ${figures.compactionsFailed} failed or timed out` : ''}`);
  if (figures.estimatedUsd > 0) notes.push(`${usd(figures.estimatedUsd)} estimated from tokens`);
  if (figures.unpricedTurns > 0) notes.push(`lower bound: ${figures.unpricedTurns} turn${figures.unpricedTurns === 1 ? '' : 's'} without a price${figures.unpricedLabels.length ? ` (${figures.unpricedLabels.join(', ')})` : ''}`);
  return parts.join(', ') + (notes.length ? ` (${notes.join('; ')})` : '');
}

/** The compactions on a line of their own (`aoo status`): how many, what they cost (all of it, late charges included), and how many failed or timed out; undefined when there were none. */
export function describeCompactions(figures: SpendFigures): string | undefined {
  if (figures.compactions === 0) return undefined;
  return `${figures.compactions} idle compaction${figures.compactions === 1 ? '' : 's'}, ${usd(figures.compactionUsd)}, in the autonomous figure${figures.compactionsFailed ? `; ${figures.compactionsFailed} failed or timed out (charges that arrive after are added)` : ''}`;
}
