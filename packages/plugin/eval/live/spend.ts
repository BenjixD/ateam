// What a live eval cost, as a lower bound: a runner reports a price for some models and not others (an OpenRouter model can come back with $0), and
// zero is not the same as free. A call with no price is counted as unknown and its model is named; the total is only what was priced.
// The shape follows the elicitation eval's record (`totalCostUsd`, `spend` by name with calls, tokens and costUsd).
export interface Usage { totalCostUsd?: number; costUsd?: number; inputTokens?: number; cachedInputTokens?: number; cachedTokens?: number; outputTokens?: number }
export interface Call { model: string; usage?: Usage }
export interface ModelSpend { calls: number; unknownCalls: number; inputTokens: number; cachedTokens: number; outputTokens: number; costUsd: number }
export interface SpendSummary { totalCostUsd: number; lowerBound: boolean; unknownModels: string[]; spend: Record<string, ModelSpend> }

/** The price reported, or undefined: absent, zero or not a number is "no price", not "free". */
export function priceOf(usage: Usage | undefined): number | undefined {
  const value = usage?.totalCostUsd ?? usage?.costUsd;
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined;
}

export function summariseSpend(calls: Call[]): SpendSummary {
  const spend: Record<string, ModelSpend> = {};
  for (const { model, usage } of calls) {
    const entry = (spend[model] ??= { calls: 0, unknownCalls: 0, inputTokens: 0, cachedTokens: 0, outputTokens: 0, costUsd: 0 });
    const price = priceOf(usage);
    entry.calls++;
    if (price === undefined) entry.unknownCalls++; else entry.costUsd += price;
    entry.inputTokens += usage?.inputTokens ?? 0;
    entry.cachedTokens += usage?.cachedInputTokens ?? usage?.cachedTokens ?? 0;
    entry.outputTokens += usage?.outputTokens ?? 0;
  }
  for (const entry of Object.values(spend)) entry.costUsd = Number(entry.costUsd.toFixed(4));
  const unknownModels = Object.entries(spend).filter(([, entry]) => entry.unknownCalls > 0).map(([model]) => model);
  const totalCostUsd = Number(Object.values(spend).reduce((sum, entry) => sum + entry.costUsd, 0).toFixed(4));
  return { totalCostUsd, lowerBound: unknownModels.length > 0, unknownModels, spend };
}

export const renderSpend = (summary: SpendSummary): string =>
  summary.lowerBound ? `at least $${summary.totalCostUsd.toFixed(2)} (priced calls only; no price was reported for ${summary.unknownModels.join(', ')})` : `$${summary.totalCostUsd.toFixed(2)}`;
