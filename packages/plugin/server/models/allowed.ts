// The user's global list of models a team may use (G9): `~/.config/agent-teams/models.json`, edited by hand or with `agent-teams models`.
// No file, or an empty list, means every model is allowed (nothing changes for a user who sets none). A model off the list is refused
// when a member is added, changed or launched; members already running on one keep running.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { configDir, writeFileAtomic } from '../shared';

export interface AllowedModel {
  /** The id `opencode models` prints: `anthropic/claude-sonnet-5-5`, `openrouter/openai/gpt-6.2-sol`. */
  id: string;
  /** What it is for, in a few words: shown to the orchestrator, which picks by the worker's needs. */
  hint?: string;
}

export interface AllowedModels {
  models: AllowedModel[];
}

export const NO_LIST: AllowedModels = { models: [] };

export const allowedModelsFile = (env: NodeJS.ProcessEnv = process.env): string => join(configDir(env), 'models.json');

/** Reads the list. No file: none. A file that cannot be read as a list throws, naming the file: a typo must not silently allow everything. */
export function readAllowedModels(env: NodeJS.ProcessEnv = process.env): AllowedModels {
  const file = allowedModelsFile(env);
  if (!existsSync(file)) return { models: [] };
  const bad = (why: string) => new Error(`${file} is not a valid allowed-models list (${why}): fix it, or run \`agent-teams models list\`. Expected {"models": [{"id": "anthropic/claude-sonnet-5-5", "hint": "general work"}]}.`);
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    throw bad((error as Error).message);
  }
  const list = (raw as { models?: unknown } | null)?.models;
  if (!Array.isArray(list)) throw bad('no "models" array');
  const models: AllowedModel[] = [];
  for (const entry of list) {
    const item = typeof entry === 'string' ? { id: entry } : (entry as { id?: unknown; hint?: unknown } | null);
    if (!item || typeof item.id !== 'string' || !item.id.trim()) throw bad('every entry needs an "id" string');
    if (item.hint !== undefined && typeof item.hint !== 'string') throw bad(`the hint of ${item.id} is not a string`);
    const id = item.id.trim();
    if (!models.some(m => m.id === id)) models.push({ id, ...(item.hint?.trim() ? { hint: item.hint.trim() } : {}) });
  }
  return { models };
}

export function writeAllowedModels(allowed: AllowedModels, env: NodeJS.ProcessEnv = process.env): void {
  writeFileAtomic(allowedModelsFile(env), JSON.stringify({ models: allowed.models }, null, 2) + '\n');
}

/** The list as lines for a person or an orchestrator: `id: hint`. */
export const describeAllowed = (allowed: AllowedModels): string[] => allowed.models.map(m => (m.hint ? `${m.id}: ${m.hint}` : m.id));

const CLAUDE_ALIASES = ['opus', 'sonnet', 'haiku'];

/**
 * The list entry a model stands for. The list holds the ids `opencode models` prints, so a model named another way is mapped to one:
 * a Claude Code model (`claude-haiku-5-5`, the aliases `opus`, `sonnet`, `haiku` as the Claude 5.5 models) is `anthropic/<model>`,
 * and a Codex model (`gpt-5.5-codex`) is `openai/<model>`, the account Codex runs on, which the list does not name unless the user adds it.
 * An id with a provider prefix is already a list id. With no provider given, a bare `claude-...` id is Anthropic's.
 */
export function listId(model: string, provider?: string): string {
  const id = model.trim();
  if (id.includes('/')) return id;
  if (provider === 'codex') return `openai/${id}`;
  if (CLAUDE_ALIASES.includes(id)) return `anthropic/claude-${id}-5-5`;
  if (provider === 'claude' || id.startsWith('claude-')) return `anthropic/${id}`;
  return id;
}

/** Why `model` (run by `provider`) may not be used, or nothing when it may (no list, no model named, or its list entry is on the list). */
export function modelRefusal(model: string | undefined, allowed: AllowedModels, who?: string, provider?: string): string | undefined {
  const named = model?.trim();
  if (!named || allowed.models.length === 0) return undefined;
  const id = listId(named, provider);
  if (allowed.models.some(m => m.id === id)) return undefined;
  const as = id === named ? '' : ` (${id} on the list)`;
  return `${who ? `${who}: ` : ''}the model "${named}"${as} is not on the user's allowed-models list (${allowedModelsFile()}). Allowed: ${allowed.models.map(m => m.id).join(', ')}. Pick one of them, or ask the user to add it (\`agent-teams models add ${id}\`).`;
}

/** The same for a Paseo provider string (`opencode/anthropic/claude-haiku-5-5`, `claude/claude-haiku-5-5`, `codex/gpt-5.5`); one with no model named is not checked. */
export function providerRefusal(provider: string, allowed: AllowedModels, who?: string): string | undefined {
  const slash = provider.indexOf('/');
  if (slash < 0) return undefined;
  const head = provider.slice(0, slash);
  const base = head.endsWith('-team') ? head.slice(0, -'-team'.length) : head;
  return modelRefusal(provider.slice(slash + 1), allowed, who, base);
}

/** The first refusal among charter members (their own model, as approved or amended), or nothing. */
export function membersRefusal(members: readonly { label: string; model?: string; provider?: string }[], allowed: AllowedModels): string | undefined {
  for (const member of members) {
    const why = modelRefusal(member.model, allowed, member.label, member.provider);
    if (why) return why;
  }
  return undefined;
}

/** Members whose model is off the list: running ones are not stopped, only reported. */
export const offList = (members: readonly { label: string; model?: string; provider?: string }[], allowed: AllowedModels): { label: string; model: string }[] =>
  members.flatMap(m => (m.model && modelRefusal(m.model, allowed, undefined, m.provider) ? [{ label: m.label, model: m.model }] : []));
