// The repository the members' worktrees are made from, set on a team that is already approved: `agent-teams team repo <team> <path>` asks the
// plugin in the daemon, which holds the charter, to record it. It is the charter's `repo` (what a template's `repo:` sets before approval): a member
// that names its own keeps it, and a worktree that already exists stays where it is. Only new worktrees (a launch, a reset) are made from it.
import { isAbsolute, resolve } from 'node:path';
import { z } from 'zod';
import { defineRpc } from '@getpaseo/plugin';
import { expandHome } from '../shared';
import { type Git, realPath, runGit } from '../worktrees';
import type { TeamStore } from './store';
import type { TeamNotes } from './teamState';

export const setRepoRpc = defineRpc({
  name: 'team.repo',
  input: z.object({
    project: z.string().min(1),
    repo: z.string().min(1),
    /** The user's yes to this change of repository, as `team approval` asks for autopilot: the repository is not changed without it. */
    confirm: z.boolean().optional(),
  }),
  output: z.object({ team: z.string(), repo: z.string(), from: z.string().optional(), changed: z.boolean() }),
});
export type RepoChange = z.output<typeof setRepoRpc.output>;

export const repoNote = (from: string | undefined, to: string): string =>
  `Repository for new worktrees ${from ? `changed from ${from} to ${to}` : `set to ${to}`} by the user, from the command line; members that name their own repo keep it, and existing worktrees stay where they are.`;

/**
 * Sets the charter's `repo` and records it as a team note. Refuses (nothing changes) for an unknown or ended team, a team with no charter, and a
 * directory that is not inside a git repository (the repository's top directory is what is recorded). The same repository again changes nothing.
 */
export async function setTeamRepo(store: TeamStore, notes: Pick<TeamNotes, 'apply'>, project: string, repo: string, options: { git?: Git; confirmed?: boolean; log?: (message: string) => void } = {}): Promise<RepoChange> {
  if (!options.confirmed) throw new Error('Changing the repository of an approved team needs the user\'s yes: ask them, and run it again with --yes only once they have said yes.');
  const id = store.idOf(project);
  const team = store.get(id);
  if (!team) throw new Error(`No team ${project}: it has not been started on this machine.`);
  if (team.endedAt) throw new Error(`Team ${team.name} has ended: its repository cannot be changed.`);
  if (!team.charter) throw new Error(`Team ${team.name} has no approved charter yet: name the repository (repo:) in the team before it is approved.`);
  const expanded = expandHome(repo);
  if (!isAbsolute(expanded)) throw new Error(`${repo} is not an absolute path: the plugin runs in the daemon and would read it from there; give the full path.`);
  const directory = resolve(expanded);
  const top = await (options.git ?? runGit)(directory, ['rev-parse', '--show-toplevel']);
  if (!top.ok) throw new Error(`${directory} is not in a git repository: ${(top.error ?? '').split('\n')[0].trim() || 'git found none'}.`);
  const to = realPath(top.stdout.trim());
  let from: string | undefined;
  store.update(id, current => {
    if (!current.charter) throw new Error(`Team ${current.name} has no approved charter yet.`);
    from = current.charter.repo;
    if (from !== to) current.charter.repo = to;
  });
  if (from === to) return { team: team.name, repo: to, changed: false };
  try {
    notes.apply(id, { decisions: { add: [repoNote(from, to)] } });
  } catch (error) {
    options.log?.(`repository of ${team.name} is ${to} now; the team note was not written: ${(error as Error).message}`);
  }
  return { team: team.name, repo: to, ...(from ? { from } : {}), changed: true };
}
