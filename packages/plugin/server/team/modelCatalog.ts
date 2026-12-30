// Whether a model is still offered, asked of the provider's catalog before a member runs on it and not found out by a failed turn (G7).
// The catalog is empty or short for a few seconds after every daemon start, so one miss is not proof: a model is `missing` only when two fresh
// lists, `confirmMs` apart, both lack it. A model that is in the list is `offered` at once and clears every earlier miss. A list that cannot be
// read or is empty says nothing (`unknown`), and the state is left as it was.
import type { PaseoApi } from '@getpaseo/client';
import { baseProvider } from './providers';

export type Offer = 'offered' | 'missing' | 'unknown';

const CACHE_MS = 60_000;
const CONFIRM_MS = 30_000;

export interface ModelCatalogDeps {
  now?: () => number;
  cacheMs?: number;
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

  constructor(private readonly deps: ModelCatalogDeps = {}) {}

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  /** The model ids the base provider offers now, from a list at most `cacheMs` old; undefined when the daemon gives none. `fresh`: this call read it. */
  private async list(paseo: PaseoApi, base: string): Promise<{ ids: Set<string>; fresh: boolean } | undefined> {
    const known = this.lists.get(base);
    if (known && this.now() - known.at < (this.deps.cacheMs ?? CACHE_MS)) return { ids: known.ids, fresh: false };
    try {
      const { models } = await paseo.providers.listModels(base as never);
      if (!models || models.length === 0) return undefined;
      const ids = new Set(models.map(model => model.id));
      this.lists.set(base, { at: this.now(), ids });
      return { ids, fresh: true };
    } catch {
      return undefined;
    }
  }

  /** Whether the provider string's model is in its catalog. A provider whose catalog is not read here (claude, codex), a string with no model, or a list that is not there: `unknown`. */
  async check(paseo: PaseoApi, provider: string): Promise<Offer> {
    const parts = split(provider);
    if (!parts) return 'unknown';
    const key = `${parts.base}/${parts.model}`;
    const listed = await this.list(paseo, parts.base);
    if (!listed) return 'unknown';
    if (listed.ids.has(parts.model)) {
      this.misses.delete(key);
      return 'offered';
    }
    const seen = this.misses.get(key);
    if (listed.fresh) this.misses.set(key, { first: seen?.first ?? this.now(), last: this.now() });
    return this.gone(provider) ? 'missing' : 'unknown';
  }

  /** Whether the model has been found missing in two fresh lists `confirmMs` apart, and not offered since. */
  gone(provider: string): boolean {
    const parts = split(provider);
    const miss = parts ? this.misses.get(`${parts.base}/${parts.model}`) : undefined;
    return miss !== undefined && miss.last - miss.first >= (this.deps.confirmMs ?? CONFIRM_MS);
  }
}
