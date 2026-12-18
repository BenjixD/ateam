// A machine that ran always-on orchestrators before they were installable (the launchd job put there with `autostart install`, an always-on
// team with a `gate.json`) is recognised the first time the registry is read and recorded as an install that adopted what was there, so it
// keeps running and nothing on the machine is touched. A machine with neither writes nothing: its registry stays absent.
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { launchAgentsDir, plistPath } from '../autostart/plist';
import { legacyTeamsDir, teamsDir } from '../shared';
import { listAlwaysOnTeams } from '../team/alwaysOn';
import { TeamStore } from '../team/store';
import { type Installed, type Registry, readRegistry, writeRegistry, gateInstalled } from './registry';

export interface LegacyDeps {
  env?: NodeJS.ProcessEnv;
  store?: TeamStore;
  /** The user's home (the launchd plist is looked for in its Library/LaunchAgents). */
  home?: string;
  now?: () => Date;
}

/** The registry with the existing setup recorded in it; undefined when there is none and nothing was found. Writes only when it records something. */
export function loadRegistry(deps: LegacyDeps = {}): Registry | undefined {
  const env = deps.env ?? process.env;
  const existing = readRegistry(env);
  if (existing) return existing;
  try {
    const store = deps.store ?? new TeamStore(teamsDir(env), legacyTeamsDir(env));
    const plist = plistPath(launchAgentsDir(deps.home ?? homedir()));
    const gated = listAlwaysOnTeams(store).filter(team => existsSync(join(store.folder(team.id), 'gate.json')));
    const hasPlist = existsSync(plist);
    if (!hasPlist && !gated.length) return undefined;
    const at = (deps.now ?? (() => new Date()))().toISOString();
    const base = (name: string, source: string, requires: string[]): Installed => ({ name, installedAt: at, source, requires, added: [], adopted: [], pending: [] });
    const registry: Registry = {};
    if (hasPlist) registry.watchdog = { ...base('watchdog', 'recognised: the launchd job was already installed', []), adopted: [{ key: 'launchd', path: plist }] };
    if (gated.length) {
      registry['pr-gate'] = { ...base('pr-gate', 'recognised: an always-on team with a gate.json', []), adopted: [{ key: 'gate:pr' }] };
      if (gated.length === 1) {
        const team = gated[0]!;
        registry['pr-review'] = {
          ...base('pr-review', 'recognised: an always-on team with a gate.json', ['watchdog', 'pr-gate']),
          team: team.id,
          adopted: [{ key: 'always-on' }, { key: 'team-file:gate.json', path: join(store.folder(team.id), 'gate.json') }],
        };
      }
    }
    writeRegistry(registry, env);
    return registry;
  } catch {
    return undefined;
  }
}

/** Whether anything always-on is installed or marked here: an installed definition, or a team someone ran `aoo enable` on. */
export function aooActive(deps: LegacyDeps = {}): boolean {
  const env = deps.env ?? process.env;
  const registry = loadRegistry(deps);
  if (registry && Object.keys(registry).length) return true;
  try {
    return listAlwaysOnTeams(deps.store ?? new TeamStore(teamsDir(env), legacyTeamsDir(env))).length > 0;
  } catch {
    return false;
  }
}

/** Whether the PR gate is on: only an installed definition turns it on. */
export const gateOn = (deps: LegacyDeps = {}): boolean => gateInstalled(loadRegistry(deps));
