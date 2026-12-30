// The rates a turn is priced at when its provider reports no cost: built in for the OpenRouter sol models, `rates.json` on top.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, describe, expect, test } from 'vitest';
import { DEFAULT_RATES, parseRates, priceTokens, ratesFromFile, rateFor } from '../../server/metrics/pricing';

const home = mkdtempSync(join(tmpdir(), 'agent-teams-measure-'));
afterEach(() => rmSync(join(home, 'rates.json'), { force: true }));
afterAll(() => rmSync(home, { recursive: true, force: true }));

describe('built-in rates', () => {
  test('G7: Claude on OpenRouter is priced, so the budget does not count its turns as $0', () => {
    expect(rateFor(DEFAULT_RATES, 'openrouter/anthropic/claude-sonnet-5.5')).toMatchObject({ input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 });
    expect(rateFor(DEFAULT_RATES, 'openrouter/anthropic/claude-opus-5.5')).toMatchObject({ input: 4, output: 20 });
    expect(rateFor(DEFAULT_RATES, 'openrouter/anthropic/claude-haiku-5.5')!.premium).toMatchObject({ above: 100_000, input: 0.5 });
    // the turn of the pilot's orchestrator at 23:35Z on 12-29 (308 in, 2455 out, 236 reasoning, 1166821 cache read, 101600 cache write)
    const turn = { input: 308, output: 2455, reasoning: 236, cacheRead: 1_166_821, cacheWrite: 101_600, cost: 0 };
    expect(priceTokens(turn, rateFor(DEFAULT_RATES, 'openrouter/anthropic/claude-sonnet-5.5')!)).toBeCloseTo(0.4, 1);
  });

  test('OpenRouter list prices for gpt-5.6-sol and gpt-6.2-sol (dollars per million tokens)', () => {
    expect(DEFAULT_RATES['openrouter/openai/gpt-5.6-sol']).toMatchObject({ input: 5, output: 30, cacheRead: 0.5, cacheWrite: 6.25 });
    expect(DEFAULT_RATES['openrouter/openai/gpt-6.2-sol']).toMatchObject({ input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 });
  });

  test('a turn is priced from them', () => {
    const rate = rateFor(DEFAULT_RATES, 'openrouter/openai/gpt-6.2-sol')!;
    expect(priceTokens({ input: 100_000, output: 1_000_000, reasoning: 0, cacheRead: 100_000, cacheWrite: 0, cost: 0 }, rate)).toBeCloseTo(0.2 + 10 + 0.01);
  });
});

describe('the premium tier from a 272k prompt', () => {
  const sol = rateFor(DEFAULT_RATES, 'openrouter/openai/gpt-6.2-sol')!;
  const turn = (input: number, cacheRead: number, output = 0) => ({ input, output, reasoning: 0, cacheRead, cacheWrite: 0, cost: 0 });

  test('the built-in rates carry it (OpenRouter\'s overrides for min_prompt_tokens 272000)', () => {
    expect(DEFAULT_RATES['openrouter/openai/gpt-6.2-sol'].premium).toEqual({ above: 272_000, input: 4, output: 15, cacheRead: 0.2, cacheWrite: 5 });
    expect(DEFAULT_RATES['openrouter/openai/gpt-5.6-sol'].premium).toEqual({ above: 272_000, input: 10, output: 45, cacheRead: 1, cacheWrite: 12.5 });
    expect(DEFAULT_RATES['openrouter/openai/gpt-5.6-sol-pro'].premium?.above).toBe(272_000);
  });

  test('a turn under the threshold is priced at the base rate, one at or over it at the premium rate (an upper bound, never lower)', () => {
    expect(priceTokens(turn(1_000_000 - 1, 0), { input: 1, output: 1, premium: { above: 1_000_000, input: 2, output: 2 } })).toBeCloseTo(0.999999);
    expect(priceTokens(turn(0, 100_000, 1_000_000), sol)).toBeCloseTo(100_000 * 0.1 / 1e6 + 10);
    expect(priceTokens(turn(0, 272_000, 1_000_000), sol)).toBeCloseTo(272_000 * 0.2 / 1e6 + 15);
    expect(priceTokens(turn(10_000, 300_000), sol)).toBeGreaterThan(priceTokens(turn(10_000, 300_000), { ...sol, premium: undefined }));
  });

  test('a rates.json entry may give one, and a bad one is dropped', () => {
    expect(parseRates(JSON.stringify({ 'a/x': { input: 1, output: 2, premium: { above: 100, input: 2, output: 4 } } }))['a/x']).toEqual({ input: 1, output: 2, premium: { above: 100, input: 2, output: 4 } });
    expect(parseRates(JSON.stringify({ 'a/x': { input: 1, output: 2, premium: { input: 2, output: 4 } } }))['a/x']).toEqual({ input: 1, output: 2 });
    expect(parseRates(JSON.stringify({ 'a/x': { input: 1, output: 2, premium: { above: 100, input: 'x' } } }))['a/x']).toEqual({ input: 1, output: 2 });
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
