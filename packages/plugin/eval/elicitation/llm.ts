// Direct model calls through OpenRouter (chat completions, tools, measured cost). No Paseo, no team: the elicitation eval is cheap on purpose.
export interface ToolDef {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}
export interface ToolCall {
  id: string;
  name: string;
  input: Record<string, unknown>;
}
export type Message =
  | { role: 'system' | 'user'; content: string }
  | { role: 'assistant'; content: string; toolCalls?: ToolCall[] }
  | { role: 'tool'; toolCallId: string; content: string };

export interface Usage {
  calls: number;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  costUsd: number;
}
export const emptyUsage = (): Usage => ({ calls: 0, inputTokens: 0, outputTokens: 0, cachedTokens: 0, costUsd: 0 });

/** Cost by role (drafter, user, grader), summed from what OpenRouter reports for each call. */
export class Meter {
  readonly roles: Record<string, Usage> = {};
  add(role: string, usage: Usage): void {
    const total = (this.roles[role] ??= emptyUsage());
    for (const key of Object.keys(usage) as Array<keyof Usage>) total[key] += usage[key];
  }
  get costUsd(): number {
    return Object.values(this.roles).reduce((sum, usage) => sum + usage.costUsd, 0);
  }
}

export interface ChatOptions {
  model: string;
  role: string;
  meter: Meter;
  messages: Message[];
  tools?: ToolDef[];
  temperature?: number;
  /** Best effort: the same seed gives the same simulated user across arms (paired runs). */
  seed?: number;
  json?: boolean;
  maxTokens?: number;
  /** Mark the system prompt cacheable (Anthropic models): the same few thousand tokens go out on every turn. */
  cacheSystem?: boolean;
}
export interface Reply {
  text: string;
  toolCalls: ToolCall[];
}

const URL = 'https://openrouter.ai/api/v1/chat/completions';

function wire(options: ChatOptions): unknown[] {
  return options.messages.map(message => {
    if (message.role === 'system') {
      return { role: 'system', content: options.cacheSystem ? [{ type: 'text', text: message.content, cache_control: { type: 'ephemeral' } }] : message.content };
    }
    if (message.role === 'tool') return { role: 'tool', tool_call_id: message.toolCallId, content: message.content };
    if (message.role === 'assistant' && message.toolCalls?.length) {
      return {
        role: 'assistant',
        content: message.content || null,
        tool_calls: message.toolCalls.map(call => ({ id: call.id, type: 'function', function: { name: call.name, arguments: JSON.stringify(call.input) } })),
      };
    }
    return { role: message.role, content: message.content };
  });
}

export async function chat(options: ChatOptions, key = process.env.OPENROUTER_API_KEY): Promise<Reply> {
  if (!key) throw new Error('OPENROUTER_API_KEY is not set');
  const body: Record<string, unknown> = {
    model: options.model,
    messages: wire(options),
    usage: { include: true },
    ...(options.temperature === undefined ? {} : { temperature: options.temperature }),
    ...(options.seed === undefined ? {} : { seed: options.seed }),
    ...(options.maxTokens ? { max_tokens: options.maxTokens } : {}),
    ...(options.json ? { response_format: { type: 'json_object' } } : {}),
    ...(options.tools?.length ? { tools: options.tools.map(tool => ({ type: 'function', function: { name: tool.name, description: tool.description, parameters: tool.parameters } })) } : {}),
  };
  let last = '';
  for (let attempt = 0; attempt < 4; attempt++) {
    if (attempt) await new Promise(resolve => setTimeout(resolve, 2000 * attempt));
    try {
      const response = await fetch(URL, { method: 'POST', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(180_000) });
      const text = await response.text();
      if (!response.ok) {
        last = `${response.status} ${text.slice(0, 300)}`;
        if (response.status === 429 || response.status >= 500) continue;
        throw new Error(`OpenRouter ${last}`);
      }
      const data = JSON.parse(text) as {
        choices?: Array<{ message?: { content?: string | null; tool_calls?: Array<{ id: string; function: { name: string; arguments: string } }> } }>;
        usage?: { prompt_tokens?: number; completion_tokens?: number; cost?: number; cost_details?: { upstream_inference_cost?: number }; prompt_tokens_details?: { cached_tokens?: number } };
        error?: { message?: string };
      };
      const message = data.choices?.[0]?.message;
      if (!message) {
        last = `no choice: ${text.slice(0, 300)}`;
        continue;
      }
      const usage = data.usage ?? {};
      options.meter.add(options.role, {
        calls: 1,
        inputTokens: usage.prompt_tokens ?? 0,
        outputTokens: usage.completion_tokens ?? 0,
        cachedTokens: usage.prompt_tokens_details?.cached_tokens ?? 0,
        // With the user's own provider key (BYOK) OpenRouter reports cost 0 and the provider's price in cost_details.
        costUsd: usage.cost || usage.cost_details?.upstream_inference_cost || 0,
      });
      return {
        text: message.content ?? '',
        toolCalls: (message.tool_calls ?? []).map(call => ({ id: call.id, name: call.function.name, input: safeParse(call.function.arguments) })),
      };
    } catch (thrown) {
      if (thrown instanceof Error && thrown.message.startsWith('OpenRouter ')) throw thrown;
      last = String(thrown);
    }
  }
  throw new Error(`OpenRouter failed after retries: ${last}`);
}

function safeParse(text: string): Record<string, unknown> {
  try {
    const value = JSON.parse(text || '{}') as unknown;
    return value && typeof value === 'object' ? (value as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/** The first JSON object in a reply (models wrap it in fences or prose now and then). */
export function parseJson<T>(text: string): T | undefined {
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end <= start) return undefined;
  try {
    return JSON.parse(text.slice(start, end + 1)) as T;
  } catch {
    return undefined;
  }
}

/** The provider prefix of an OpenRouter model id (`anthropic/claude-sonnet-5.5` -> `anthropic`). */
export const family = (model: string): string => model.replace(/^~/, '').split('/')[0];
export const sameFamily = (a: string, b: string): boolean => family(a) === family(b);
