// Whether a model is still offered, asked of the provider's catalog before a member runs on it and not found out by a failed turn (G7).
// The catalog is empty or short for a few seconds after every daemon start, so one miss is not proof: a model is `missing` only when two fresh
// lists, `confirmMs` apart, both lack it. A model that is in the list is `offered` at once and clears every earlier miss. A list that cannot be
// read or is empty says nothing (`unknown`), and the state is left as it was.
import type { PaseoApi } from '@getpaseo/client';
import { baseProvider } from './providers';

export type Offer = 'offered' | 'missing' | 'unknown';

// Shorter than CONFIRM_MS, so two looks that far apart are two lists, and the several models of one scan share one.
const CACHE_MS = 20_000;
const CONFIRM_MS = 30_000;
// A look that gates a decision (a move without the user's yes) reads a list this young, never an older cached one.
const FRESH_MS = 3_000;

export interface ModelCatalogDeps {
  now?: () => number;
  cacheMs?: number;
  freshMs?: number;
  confirmMs?: number;
}

/** The base provider and model a provider string names (`opencode-team/anthropic/claude-sonnet-5-5`), or nothing when it names none or its catalog is not read (only opencode's ids are the plain `provider/model` it prints). */
function split(provider: string): { base: string; model: string } | undefined {
  const base = baseProvider(provider);
  const model = provider.slice(provider.indexOf('/') + 1);
  return base === 'opencode' && provider.includes('/') && model.includes('/') ? { base, model } : undefined;
}

export class ModelCatalog {
  private readonly lists = new Map<string, { at: number; ids: Set<string> }>();
  private readonly misses = new Map<string, { first: number; last: number }>();
  private readonly seen = new Map<string, number>();

  constructor(private readonly deps: ModelCatalogDeps = {}) {}

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  /** The model ids the base provider offers now, from a list at most `cacheMs` old (`at`: when it was read); undefined when the daemon gives none. */
  private async list(paseo: PaseoApi, base: string, fresh = false): Promise<{ ids: Set<string>; at: number } | undefined> {
    const known = this.lists.get(base);
    if (known && this.now() - known.at < (fresh ? this.deps.freshMs ?? FRESH_MS : this.deps.cacheMs ?? CACHE_MS)) return known;
    try {
      const { models } = await paseo.providers.listModels(base as never);
      if (!models || models.length === 0) return undefined;
      const list = { at: this.now(), ids: new Set(models.map(model => model.id)) };
      this.lists.set(base, list);
      return list;
    } catch {
      return undefined;
    }
  }

  /** Whether the provider string's model is in its catalog. A provider whose catalog is not read here (claude, codex), a string with no model, or a list that is not there: `unknown`. `fresh`: from a list read just now, not a cached one. */
  async check(paseo: PaseoApi, provider: string, fresh = false): Promise<Offer> {
    const parts = split(provider);
    if (!parts) return 'unknown';
    return this.judge(provider, await this.list(paseo, parts.base, fresh));
  }

  /** Two models judged against one list read just now, so that "this one is gone and that one is offered" is never said of two different moments. Models of different providers: `unknown` for both. */
  async pair(paseo: PaseoApi, first: string, second: string): Promise<[Offer, Offer]> {
    const a = split(first);
    const b = split(second);
    if (!a || !b || a.base !== b.base) return ['unknown', 'unknown'];
    const listed = await this.list(paseo, a.base, true);
    return [this.judge(first, listed), this.judge(second, listed)];
  }

  private judge(provider: string, listed: { ids: Set<string>; at: number } | undefined): Offer {
    const parts = split(provider);
    if (!parts || !listed) return 'unknown';
    const key = `${parts.base}/${parts.model}`;
    if (listed.ids.has(parts.model)) {
      this.misses.delete(key);
      this.seen.delete(key);
      return 'offered';
    }
    // A miss counts once for each list it is found missing in, whichever model of the scan reads the list first.
    if (this.seen.get(key) !== listed.at) {
      this.seen.set(key, listed.at);
      this.misses.set(key, { first: this.misses.get(key)?.first ?? listed.at, last: listed.at });
    }
    return this.gone(provider) ? 'missing' : 'unknown';
  }

  /** Whether some model has been missing from a list but not yet in two lists far enough apart: another look is due soon. */
  suspected(): boolean {
    return [...this.misses.values()].some(miss => miss.last - miss.first < (this.deps.confirmMs ?? CONFIRM_MS));
  }

  /** Whether the model has been found missing in two fresh lists `confirmMs` apart, and not offered since. */
  gone(provider: string): boolean {
    const parts = split(provider);
    const miss = parts ? this.misses.get(`${parts.base}/${parts.model}`) : undefined;
    return miss !== undefined && miss.last - miss.first >= (this.deps.confirmMs ?? CONFIRM_MS);
  }
}
