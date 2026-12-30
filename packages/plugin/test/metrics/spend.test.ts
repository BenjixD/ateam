// What the turns cost split by what started them, priced from tokens for a provider that reports none, and a provider limit.
import { describe, expect, test } from 'vitest';
import { countedUsd, describeCompactions, describeSpend, spendOf } from '../../server/metrics/spend';
import { classifyTurn } from '../../server/metrics/trigger';
import { lacksCost, parseRates, priceTokens, rateFor } from '../../server/metrics/pricing';
import { providerAuth, providerFault, providerLimit } from '../../server/team/providerFault';

const DAY = '2026-12-17';
const tok = (cost: number, input = 10) => ({ input, output: 1, reasoning: 0, cacheRead: 0, cacheWrite: 0, cost });
let n = 0;
const line = (extra: Record<string, unknown>) => JSON.stringify({ k: 'turn', key: `a:t${++n}`, label: 'orchestrator', agent: 'a', at: `${DAY}T12:00:00.000Z`, tasks: [], ...extra });
const text = (...lines: string[]) => lines.join('\n') + '\n';

describe('spendOf', () => {
  test('splits autonomous (schedule, event, restart, unknown) from asked (user, task); untagged lines are in neither', () => {
    const t = text(
      line({ trigger: 'schedule', tokens: tok(1) }), line({ trigger: 'event', tokens: tok(2) }), line({ trigger: 'plugin-restart', tokens: tok(4) }), line({ trigger: 'unknown', tokens: tok(8) }),
      line({ trigger: 'user', tokens: tok(16) }), line({ trigger: 'task', tokens: tok(32) }), line({ tokens: tok(64) }),
    );
    const figures = spendOf(t, {});
    expect(figures).toMatchObject({ autonomousUsd: 15, askedUsd: 48, untaggedUsd: 64, turns: 7, unpricedTurns: 0 });
    expect(countedUsd(figures, 'autonomous')).toBe(15);
    expect(countedUsd(figures, 'all')).toBe(127);
  });

  test('a task turn counts for the root of its chain: autonomous origin is autonomous, asked or no origin is asked', () => {
    const t = text(line({ trigger: 'task', origin: 'autonomous', tokens: tok(2) }), line({ trigger: 'task', origin: 'asked', tokens: tok(4) }), line({ trigger: 'task', tokens: tok(8) }), line({ trigger: 'user', origin: 'autonomous', tokens: tok(16) }));
    expect(spendOf(t, {})).toMatchObject({ autonomousUsd: 2, askedUsd: 28 });
  });

  test('each turn once; other days, before `since` and after `until` left out', () => {
    const dup = line({ trigger: 'schedule', tokens: tok(1), at: `${DAY}T12:30:00.000Z` });
    const other = line({ trigger: 'schedule', tokens: tok(5), at: '2026-12-16T12:00:00.000Z' });
    const early = line({ trigger: 'schedule', tokens: tok(7), at: `${DAY}T12:00:00.000Z` });
    expect(spendOf(text(dup, dup, other, early), { day: DAY }).autonomousUsd).toBe(8);
    expect(spendOf(text(dup, early), { day: DAY, since: `${DAY}T12:15:00.000Z` }).autonomousUsd).toBe(1);
    expect(spendOf(text(dup, early), { until: `${DAY}T12:15:00.000Z` }).autonomousUsd).toBe(7);
  });

  test('a turn with tokens and no price is a gap: the total is a lower bound and names whose; a turn with no tokens is free', () => {
    const t = text(
      line({ trigger: 'task', label: 'reviewer-gpt', tokens: tok(0, 2_600_000) }), line({ trigger: 'task', label: 'reviewer-gpt', tokens: tok(0, 5) }),
      line({ trigger: 'schedule', tokens: tok(2) }), line({ trigger: 'schedule', tokens: { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, cost: 0 } }), line({ trigger: 'schedule', label: 'coder', gap: 'unsupported:claude' }),
    );
    const figures = spendOf(t, {});
    expect(figures).toMatchObject({ autonomousUsd: 2, askedUsd: 0, unpricedTurns: 3, unpricedLabels: ['reviewer-gpt', 'coder'] });
    expect(describeSpend(figures)).toBe('autonomous $2.00, asked $0.00 (lower bound: 3 turns without a price (reviewer-gpt, coder))');
  });

  test('compactions are autonomous dollars and are also shown on their own, failed ones counted (their calls are paid for)', () => {
    const t = text(
      line({ trigger: 'compaction', compaction: 'completed', tokens: tok(0.25) }),
      line({ trigger: 'compaction', compaction: 'timeout', tokens: tok(0.5) }),
      line({ trigger: 'compaction', compaction: 'failed', tokens: { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, cost: 0 } }),
      line({ trigger: 'user', tokens: tok(2) }),
    );
    const figures = spendOf(t, {});
    expect(figures).toMatchObject({ autonomousUsd: 0.75, askedUsd: 2, compactionUsd: 0.75, compactions: 3, compactionsFailed: 2 });
    expect(countedUsd(figures, 'autonomous')).toBeCloseTo(0.75);
    expect(countedUsd(figures, 'all')).toBeCloseTo(2.75);
    expect(describeSpend(figures)).toBe('autonomous $0.75, asked $2.00 (3 idle compactions cost $0.75, in the autonomous figure; 2 failed or timed out)');
    expect(describeSpend(spendOf(text(line({ trigger: 'user', tokens: tok(1) })), {}))).not.toContain('compaction');
  });

  test('an estimated cost counts, is marked as an estimate, and a reported cost wins', () => {
    const t = text(line({ trigger: 'user', tokens: tok(0, 1000), estCost: 3 }), line({ trigger: 'user', tokens: tok(1), estCost: 99 }));
    const figures = spendOf(t, {});
    expect(figures).toMatchObject({ askedUsd: 4, estimatedUsd: 3, unpricedTurns: 0 });
    expect(describeSpend(figures)).toBe('autonomous $0.00, asked $4.00 ($3.00 estimated from tokens)');
  });

  test('torn lines and other kinds are skipped', () => {
    expect(spendOf(text('{"k":"baseline"}', line({ trigger: 'schedule', tokens: tok(1) }), '{"k":"turn","key":"x","at'), {}).turns).toBe(1);
  });
});

describe('compaction top-ups', () => {
  test('a charge that arrived after a timeout adds dollars and is not another compaction; the compaction line says so', () => {
    const t = text(line({ trigger: 'compaction', compaction: 'timeout', tokens: tok(0) }), line({ trigger: 'compaction', compaction: 'timeout', topUp: true, tokens: tok(0.25) }));
    const figures = spendOf(t, {});
    expect(figures).toMatchObject({ compactions: 1, compactionsFailed: 1, compactionUsd: 0.25, autonomousUsd: 0.25 });
    expect(describeCompactions(figures)).toBe('1 idle compaction, $0.25, in the autonomous figure; 1 failed or timed out (charges that arrive after are added)');
    expect(describeCompactions(spendOf('', {}))).toBeUndefined();
  });
});

describe('classifyTurn', () => {
  const prompt = (t?: string) => ({ read: true, ...(t === undefined ? {} : { text: t }) });
  test('what the plugin queued wins', () => {
    expect(classifyTurn('plugin-restart', prompt('hello'))).toBe('plugin-restart');
    expect(classifyTurn('task', prompt('hello'))).toBe('task');
  });
  test('a schedule fire, a change-request update, an agent message, a plugin prompt, a typed prompt, no prompt, an unreadable timeline', () => {
    expect(classifyTurn(undefined, prompt('<paseo-message from="schedule" kind="schedule">go</paseo-message>'))).toBe('schedule');
    expect(classifyTurn(undefined, prompt('<paseo-system>run the hourly review</paseo-system>'))).toBe('schedule');
    expect(classifyTurn(undefined, prompt('<paseo-message kind="change-request-update">PR 5 checks passed</paseo-message>'))).toBe('event');
    expect(classifyTurn(undefined, prompt('<paseo-message kind="agent-message">hi</paseo-message>'))).toBe('task');
    expect(classifyTurn(undefined, prompt('[task T-9 from orchestrator] do it'))).toBe('task');
    expect(classifyTurn(undefined, prompt('Fix the bug (Sent by the plugin, not typed by the user.)'))).toBe('task');
    expect(classifyTurn(undefined, prompt('please review PR 5'))).toBe('user');
    expect(classifyTurn(undefined, prompt())).toBe('event');
    expect(classifyTurn(undefined, { read: false })).toBe('unknown');
  });
});

describe('pricing', () => {
  const rates = parseRates('{"openrouter/openai/gpt-5.6-sol":{"input":5,"output":30,"cacheRead":0.5},"bad":{"input":"x"},"openrouter/openai":{"input":1,"output":1}}');
  test('only a well-formed rate is kept, a model is looked up exactly then by its longest prefix', () => {
    expect(Object.keys(rates)).toEqual(['openrouter/openai/gpt-5.6-sol', 'openrouter/openai']);
    expect(rateFor(rates, 'openrouter/openai/gpt-5.6-sol')).toMatchObject({ input: 5 });
    expect(rateFor(rates, 'openrouter/openai/gpt-5.7')).toMatchObject({ input: 1 });
    expect(rateFor(rates, 'anthropic/x')).toBeUndefined();
    expect(rateFor(rates, undefined)).toBeUndefined();
    expect(parseRates('not json')).toEqual({});
  });
  test('dollars per million tokens; the cache write falls back to the input rate; no cost reported is detected', () => {
    const t = { input: 1_000_000, output: 100_000, reasoning: 0, cacheRead: 2_000_000, cacheWrite: 1_000_000, cost: 0 };
    expect(priceTokens(t, rates['openrouter/openai/gpt-5.6-sol']!)).toBeCloseTo(5 + 3 + 1 + 5, 6);
    expect(lacksCost(t)).toBe(true);
    expect(lacksCost({ ...t, cost: 0.1 })).toBe(false);
    expect(lacksCost({ ...t, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 })).toBe(false);
  });
});

describe('providerLimit', () => {
  test('a budget, quota, credit or rate-limit refusal is a limit; an ordinary failure is not', () => {
    expect(providerLimit('Workspace monthly budget of $10000.00 exceeded')).toContain('monthly budget');
    expect(providerLimit('429 Too Many Requests')).toBeDefined();
    expect(providerLimit('You exceeded your current quota')).toBeDefined();
    expect(providerLimit('Insufficient credits')).toBeDefined();
    expect(providerLimit('model not found: foo')).toBeUndefined();
    expect(providerLimit('socket closed')).toBeUndefined();
    expect(providerLimit(undefined)).toBeUndefined();
  });
});

describe('providerAuth and providerFault', () => {
  test('names a refused account, key or sign-in', () => {
    for (const text of ['User not found.', '{"error":{"message":"User not found.","code":401}}', '401 Unauthorized', 'Invalid API key', 'invalid x-api-key', 'Incorrect API key provided: sk-...', 'Authentication failed', 'No auth credentials found', 'The API key is expired', 'OAuth token expired', 'Your account has been suspended', '403 Forbidden', 'You are not logged in'])
      expect(providerAuth(text)).toBeDefined();
  });
  test('leaves other failures alone', () => {
    for (const text of ['socket closed', 'model not found: foo', 'Cannot reach OpenCode v2 server', 'ECONNRESET', 'tool call failed: file not found', 'Model unavailable: x', 'port 4010 is busy', undefined, ''])
      expect(providerAuth(text)).toBeUndefined();
  });
  test('a limit wins over a sign-in problem; each carries its kind', () => {
    expect(providerFault('429 Too Many Requests')?.kind).toBe('limit');
    expect(providerFault('401 and a monthly budget exceeded')?.kind).toBe('limit');
    expect(providerFault('User not found')).toEqual({ kind: 'auth', message: 'User not found' });
    expect(providerFault('socket closed')).toBeUndefined();
  });
  test('the three outage texts of the AOO pilot (G7) are provider faults, with their kinds', () => {
    expect(providerFault('[System Error] x-api-key header is required')).toMatchObject({ kind: 'auth' });
    expect(providerFault('{"type":"authentication_error","message":"x-api-key header is required"}')?.kind).toBe('auth');
    expect(providerFault('Model unavailable: anthropic/claude-sonnet-5-5')?.kind).toBe('unavailable');
    expect(providerFault("Can't reach api.anthropic.com (ENOTFOUND)")?.kind).toBe('network');
    expect(providerFault('getaddrinfo ENOTFOUND api.anthropic.com')?.kind).toBe('network');
    expect(providerFault('Timed out waiting for response headers')?.kind).toBe('network');
  });
  test('a local server that is down is no network fault: a reload helps there', () => {
    for (const text of ['Cannot reach OpenCode v2 server', 'connect ECONNREFUSED 127.0.0.1:4096', 'ECONNRESET', 'socket closed']) expect(providerFault(text)).toBeUndefined();
  });
  test('masks a key the error echoes, and the 401 in a stack line is no sign-in error', () => {
    const fault = providerFault('401 Unauthorized: Incorrect API key provided: sk-or-v1-0123456789abcdef0123456789abcdef');
    expect(fault?.kind).toBe('auth');
    expect(fault?.message).not.toContain('0123456789abcdef');
    expect(providerAuth('at run (/app/server.js:401:12)')).toBeUndefined();
    expect(providerAuth('at run (/app/server.js:12:401)')).toBeUndefined();
  });
});
