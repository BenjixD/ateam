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

/** Only opencode ids (`provider/model`, as `opencode models` prints them) are on the list: a member on the claude or codex provider names its model its own way. */
export const listedProvider = (provider: string | undefined): boolean => provider !== 'claude' && provider !== 'codex';

/** Why `model` may not be used, or nothing when it may (no list, no model named, or it is on the list). */
export function modelRefusal(model: string | undefined, allowed: AllowedModels, who?: string): string | undefined {
  const id = model?.trim();
  if (!id || allowed.models.length === 0 || allowed.models.some(m => m.id === id)) return undefined;
  return `${who ? `${who}: ` : ''}the model "${id}" is not on the user's allowed-models list (${allowedModelsFile()}). Allowed: ${allowed.models.map(m => m.id).join(', ')}. Pick one of them, or ask the user to add it (\`agent-teams models add ${id}\`).`;
}

/** The first refusal among charter members (their own model, as approved or amended), or nothing. */
export function membersRefusal(members: readonly { label: string; model?: string; provider?: string }[], allowed: AllowedModels): string | undefined {
  for (const member of members) {
    if (!listedProvider(member.provider)) continue;
    const why = modelRefusal(member.model, allowed, member.label);
    if (why) return why;
  }
  return undefined;
}

/** Members whose model is off the list: running ones are not stopped, only reported. */
export const offList = (members: readonly { label: string; model?: string; provider?: string }[], allowed: AllowedModels): { label: string; model: string }[] =>
  members.flatMap(m => (listedProvider(m.provider) && m.model && modelRefusal(m.model, allowed) ? [{ label: m.label, model: m.model }] : []));
