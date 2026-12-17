// A reader for the user's inbox (`~/.agent-teams/inbox.jsonl`), where an always-on orchestrator leaves what it wants the user to know
// while no terminal is attached. This side only reads: whoever writes the inbox owns the file. One JSON object per line; a line that
// is not one, or has no time and no text, is skipped, so a half-written last line or a newer field cannot stop `aoo attach`.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { agentTeamsHome } from '../shared';
import { writeFileAtomic } from '../shared/atomicWrite';
import type { Team } from '../model/types';

export interface InboxEntry {
  /** When it was written (ISO 8601): `at`, or `ts`. */
  at: string;
  /** The team it is about, by id or name; absent: it is for the user whatever the team. */
  team?: string;
  kind?: string;
  title: string;
  text?: string;
  /** A link to what it is about (the PR). */
  url?: string;
}

export const inboxFile = (env: NodeJS.ProcessEnv = process.env): string => join(agentTeamsHome(env), 'inbox.jsonl');

const str = (value: unknown): string | undefined => (typeof value === 'string' && value.trim() ? value.trim() : undefined);

/** The inbox entries in file order; none when the file is missing. */
export function readInbox(file: string = inboxFile()): InboxEntry[] {
  if (!existsSync(file)) return [];
  const entries: InboxEntry[] = [];
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    let raw: Record<string, unknown>;
    try {
      const parsed = JSON.parse(line) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
      raw = parsed as Record<string, unknown>;
    } catch {
      continue;
    }
    const at = str(raw.at) ?? str(raw.ts);
    const title = str(raw.title) ?? str(raw.text) ?? str(raw.message);
    if (!at || !Number.isFinite(Date.parse(at)) || !title) continue;
    const text = str(raw.text);
    entries.push({ at, title, ...(str(raw.team) ? { team: str(raw.team)! } : {}), ...(str(raw.kind) ? { kind: str(raw.kind)! } : {}), ...(text && text !== title ? { text } : {}), ...(str(raw.url) ? { url: str(raw.url)! } : {}) });
  }
  return entries;
}

/** The entries about this team (its id or name) or about none, written after `since` (all of them when it is absent). */
export function inboxFor(entries: InboxEntry[], team: Pick<Team, 'id' | 'name'>, since?: string): InboxEntry[] {
  const after = since ? Date.parse(since) : Number.NEGATIVE_INFINITY;
  return entries.filter(entry => (!entry.team || entry.team === team.id || entry.team.toLowerCase() === team.name.toLowerCase()) && Date.parse(entry.at) > after);
}

const seenFile = (env: NodeJS.ProcessEnv, teamId: string): string => join(agentTeamsHome(env), 'aoo', `${teamId}.json`);

/** When the user last attached to this team, if ever. */
export function lastAttach(teamId: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  try {
    return str((JSON.parse(readFileSync(seenFile(env, teamId), 'utf8')) as { lastAttachAt?: unknown }).lastAttachAt);
  } catch {
    return undefined;
  }
}

export function markAttached(teamId: string, now: Date, env: NodeJS.ProcessEnv = process.env): void {
  writeFileAtomic(seenFile(env, teamId), JSON.stringify({ lastAttachAt: now.toISOString() }) + '\n');
}
