// The rates a turn is priced at when its provider reports no cost: built in for the OpenRouter sol models, `rates.json` on top.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, describe, expect, test } from 'vitest';
import { DEFAULT_RATES, priceTokens, ratesFromFile, rateFor } from '../../server/metrics/pricing';

const home = mkdtempSync(join(tmpdir(), 'agent-teams-measure-'));
afterEach(() => rmSync(join(home, 'rates.json'), { force: true }));
afterAll(() => rmSync(home, { recursive: true, force: true }));

describe('built-in rates', () => {
  test('OpenRouter list prices for gpt-5.6-sol and gpt-6.2-sol (dollars per million tokens)', () => {
    expect(DEFAULT_RATES['openrouter/openai/gpt-5.6-sol']).toEqual({ input: 5, output: 30, cacheRead: 0.5, cacheWrite: 6.25 });
    expect(DEFAULT_RATES['openrouter/openai/gpt-6.2-sol']).toEqual({ input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 });
  });

  test('a turn is priced from them', () => {
    const rate = rateFor(DEFAULT_RATES, 'openrouter/openai/gpt-6.2-sol')!;
    expect(priceTokens({ input: 1_000_000, output: 1_000_000, reasoning: 0, cacheRead: 2_000_000, cacheWrite: 0, cost: 0 }, rate)).toBeCloseTo(2 + 10 + 0.2);
  });
});

describe('rates.json', () => {
  const rates = () => ratesFromFile({ AGENT_TEAMS_HOME: home } as NodeJS.ProcessEnv)();

  test('without the file the built-in rates stand', () => {
    expect(rates()).toEqual(DEFAULT_RATES);
  });

  test('its entries are added, and one for a built-in model replaces it', () => {
    mkdirSync(home, { recursive: true });
    writeFileSync(join(home, 'rates.json'), JSON.stringify({ 'acme/x': { input: 1, output: 2 }, 'openrouter/openai/gpt-6.2-sol': { input: 3, output: 4 } }));
    expect(rates()['acme/x']).toEqual({ input: 1, output: 2 });
    expect(rates()['openrouter/openai/gpt-6.2-sol']).toEqual({ input: 3, output: 4 });
    expect(rates()['openrouter/openai/gpt-5.6-sol']).toEqual(DEFAULT_RATES['openrouter/openai/gpt-5.6-sol']);
  });

  test('a file that is not JSON leaves the built-in rates', () => {
    writeFileSync(join(home, 'rates.json'), 'oops');
    expect(rates()).toEqual(DEFAULT_RATES);
  });
});
