// What `ateam aoo install` put on the machine, one entry per definition, in `~/.agent-teams/aoo/installed.json`. Uninstall removes only
// what an entry says was added; things that were already there (adopted) are left. The file is absent until something is installed (or an
// existing always-on setup is recognised, see legacy.ts): a fresh machine has none, and then nothing always-on runs.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { agentTeamsHome, writeFileAtomic } from '../shared';

export interface Item {
  /** `launchd`, `gate:pr`, `always-on`, `team-file:<file>`, `template:<file>` or `schedule:<name>` (the step's key). */
  key: string;
  /** launchd: the plist. team-file, template: the file written. */
  path?: string;
  /** team-file, template: the sha256 of what was written, so a file the user edited since is left alone. */
  sha?: string;
  /** schedule: the Paseo schedule install made, and what it was declared as (status shows it; a second install compares with it). */
  schedule?: { id: string; name: string; cron: string; timezone?: string; promptSha: string };
}

export interface Installed {
  name: string;
  installedAt: string;
  source: string;
  requires: string[];
  team?: string;
  settings?: Record<string, string | string[]>;
  /** What install did. Uninstall undoes exactly this. */
  added: Item[];
  /** What was already there when install ran (or before it was recorded): left in place by uninstall. */
  adopted: Item[];
  /** Steps that wait for something (a team), with the reason. */
  pending: string[];
}

export type Registry = Record<string, Installed>;

export const registryFile = (env: NodeJS.ProcessEnv = process.env): string => join(agentTeamsHome(env), 'aoo', 'installed.json');

/** The registry, or undefined when the file does not exist (nothing was ever installed here). An unreadable file counts as empty. */
export function readRegistry(env: NodeJS.ProcessEnv = process.env): Registry | undefined {
  const file = registryFile(env);
  if (!existsSync(file)) return undefined;
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8')) as Registry;
    return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  } catch {
    return {};
  }
}

export function writeRegistry(registry: Registry, env: NodeJS.ProcessEnv = process.env): void {
  writeFileAtomic(registryFile(env), JSON.stringify(registry, null, 2) + '\n');
}

export const hasItem = (entry: Installed | undefined, key: string): boolean => Boolean(entry && [...entry.added, ...entry.adopted].some(item => item.key === key));

export const gateInstalled = (registry: Registry | undefined): boolean => Object.values(registry ?? {}).some(entry => hasItem(entry, 'gate:pr'));
