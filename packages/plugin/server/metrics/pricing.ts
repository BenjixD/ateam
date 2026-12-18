// Price from tokens, for a model whose provider reports no cost (OpenRouter's gpt-5.6 reports $0). Only for a rate the user has given:
// `rates.json` in the agent-teams home (`~/.agent-teams/rates.json`), dollars per million tokens by model, e.g.
//   { "openrouter/openai/gpt-5.6-sol": { "input": 5, "output": 30, "cacheRead": 0.5, "cacheWrite": 6 } }
// A model with no entry is not priced: its turns stay unpriced and the totals say they are a lower bound. No rate is built in: a
// made-up price would be worse than a marked gap.
import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { agentTeamsHome } from '../shared';
import type { Tokens } from './tokens';

export interface Rate {
  input: number;
  output: number;
  cacheRead?: number;
  cacheWrite?: number;
  /** Reasoning tokens; default: the output rate. */
  reasoning?: number;
}

export type Rates = Record<string, Rate>;

const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0;

/** The rates in a rates file's text; an entry that is not a rate is left out, a text that is not JSON gives none. */
export function parseRates(text: string): Rates {
  let raw: unknown;
  try { raw = JSON.parse(text); } catch { return {}; }
  const rates: Rates = {};
  if (!raw || typeof raw !== 'object') return rates;
  for (const [model, rate] of Object.entries(raw as Record<string, Record<string, unknown>>)) {
    if (!rate || !finite(rate.input) || !finite(rate.output)) continue;
    rates[model] = { input: rate.input, output: rate.output, ...(finite(rate.cacheRead) ? { cacheRead: rate.cacheRead } : {}), ...(finite(rate.cacheWrite) ? { cacheWrite: rate.cacheWrite } : {}), ...(finite(rate.reasoning) ? { reasoning: rate.reasoning } : {}) };
  }
  return rates;
}

/** The rate for a model: its own entry, else the longest entry the model name starts with. */
export function rateFor(rates: Rates, model: string | undefined): Rate | undefined {
  if (!model) return undefined;
  if (rates[model]) return rates[model];
  const key = Object.keys(rates).filter(k => model.startsWith(k)).sort((a, b) => b.length - a.length)[0];
  return key ? rates[key] : undefined;
}

/** Dollars for the tokens at the rate (per million). A cache rate that is missing falls back to the input rate. */
export function priceTokens(tokens: Tokens, rate: Rate): number {
  const million = 1_000_000;
  return (tokens.input * rate.input + tokens.output * rate.output + tokens.reasoning * (rate.reasoning ?? rate.output)
    + tokens.cacheRead * (rate.cacheRead ?? rate.input) + tokens.cacheWrite * (rate.cacheWrite ?? rate.input)) / million;
}

/** True when the turn used tokens but the provider put no price on them. */
export const lacksCost = (tokens: Tokens): boolean => !(tokens.cost > 0) && tokens.input + tokens.output + tokens.reasoning + tokens.cacheRead + tokens.cacheWrite > 0;

export type RatesSource = () => Rates;

/** The rates file, read again only when it changed. */
export function ratesFromFile(env: NodeJS.ProcessEnv = process.env): RatesSource {
  const file = join(agentTeamsHome(env), 'rates.json');
  let cached: { mtime: number; rates: Rates } | undefined;
  return () => {
    try {
      const mtime = statSync(file).mtimeMs;
      if (!cached || cached.mtime !== mtime) cached = { mtime, rates: parseRates(readFileSync(file, 'utf8')) };
      return cached.rates;
    } catch {
      return {};
    }
  };
}
