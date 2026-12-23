// The team's approval mode, changed while it runs: the sidebar's "permission mode" modal calls `ateam team approval`, which asks
// the plugin in the daemon to do it here. The mode lives in the charter and `rulesOf(team.charter)` reads it from the store on every request, so
// the next request a member raises is decided under the new mode. The change is recorded as a team note (the sidebar's "Team notes").
import { z } from 'zod';
import { defineRpc } from '@getpaseo/plugin';
import { APPROVAL_ALIASES, APPROVAL_MODES, readApproval, readStoredApproval, type ApprovalMode, type ApprovalSpelling } from '../model';
import type { TeamStore } from './store';
import type { TeamNotes } from './teamState';

const modeSchema = z.enum(['autopilot', 'supervised', 'manual']);
/** The old names still arrive from an older client or a person typing them. */
const spellingSchema = z.enum([...APPROVAL_MODES, ...(Object.keys(APPROVAL_ALIASES) as Array<keyof typeof APPROVAL_ALIASES>)]);

/** `ateam team approval <team> <mode>` (what choosing a mode in the sidebar's modal runs). */
export const setApprovalRpc = defineRpc({
  name: 'team.approval',
  input: z.object({
    project: z.string().min(1),
    mode: spellingSchema,
    /** The user's yes to autopilot, asked for in the modal before the call: autopilot is not set without it. */
    confirmAutopilot: z.boolean().optional(),
    /** The agent whose shell ran the CLI ($PASEO_AGENT_ID), when there is one: a member of the team is refused, however it spelled the command. */
    caller: z.string().min(1).optional(),
  }),
  output: z.object({ team: z.string(), from: modeSchema, to: modeSchema, changed: z.boolean() }),
});
export type ApprovalChange = z.output<typeof setApprovalRpc.output>;

/** What `PermissionPolicy.keepAuto` writes as the anchor of a grant the plugin gave on its own (the user did not say it); a test pins it. */
export const PLUGIN_GRANT_ANCHOR = 'allowed by the plugin for the orchestrator';

/** The note the team keeps of a change: who sees it in "Team notes" knows what governs requests now, and from when. */
export const approvalNote = (from: ApprovalMode, to: ApprovalMode, dropped = 0): string =>
  `Approval mode changed from ${from} to ${to} by the user, from the sidebar; it governs every request raised from now on.${dropped ? ` ${dropped} allow${dropped === 1 ? '' : 's'} the plugin had kept on its own for members ${dropped === 1 ? 'was' : 'were'} dropped, so those requests ask the user again.` : ''}`;

/**
 * Sets the team's approval mode and records it. Refuses (nothing changes) for a caller that is a member of the team (the mode is the user's: the orchestrator and
 * the user's own shell may run it, a coder, reviewer or communicator may not), for an unknown or ended team, a team with no charter (the mode
 * is the charter's: approve a team first) and autopilot without the user's yes. The same mode again changes and records nothing.
 */
export function setApprovalMode(store: TeamStore, notes: Pick<TeamNotes, 'apply'>, project: string, spelling: ApprovalSpelling, options: { confirmAutopilot?: boolean; caller?: string; log?: (message: string) => void } = {}): ApprovalChange {
  const mode = readApproval(spelling);
  if (!mode) throw new Error(`The mode is ${APPROVAL_MODES.join(', ')} (not "${spelling}").`);
  const id = store.idOf(project);
  const team = store.get(id);
  if (!team) throw new Error(`No team ${project}: it has not been started on this machine.`);
  if (team.endedAt) throw new Error(`Team ${team.name} has ended: its approval mode cannot be changed.`);
  if (options.caller && team.members.some(m => m.agentId === options.caller && m.label !== 'orchestrator' && m.agentId !== team.orchestrator?.agentId)) throw new Error(`Only the user changes the team's approval mode: ${team.name}'s members do not (this ran in a member's shell).`);
  if (!team.charter) throw new Error(`Team ${team.name} has no approved charter yet, so no mode to change: approve a team first.`);
  if (mode === 'autopilot' && !options.confirmAutopilot) throw new Error('autopilot lets every member request through without asking: it needs the user\'s yes (confirmAutopilot).');
  let from: ApprovalMode = readStoredApproval(team.charter.approval) ?? team.charter.approval;
  let dropped = 0;
  store.update(id, current => {
    if (!current.charter) throw new Error(`Team ${current.name} has no approved charter yet, so no mode to change: approve a team first.`);
    from = readStoredApproval(current.charter.approval) ?? current.charter.approval;
    if (from === mode) return;
    current.charter.approval = mode;
    // Under `manual` the user decides every prompt: what the plugin kept on its own under a laxer mode (never what the user allowed) must not still answer for them.
    if (mode === 'manual') {
      const theirs = <T extends { anchor?: string }>(grants: T[] | undefined): T[] | undefined => grants?.filter(grant => grant.anchor !== PLUGIN_GRANT_ANCHOR);
      const folders = theirs(current.folderGrants);
      const actions = theirs(current.actionGrants);
      dropped = (current.folderGrants?.length ?? 0) - (folders?.length ?? 0) + (current.actionGrants?.length ?? 0) - (actions?.length ?? 0);
      if (folders) current.folderGrants = folders;
      if (actions) current.actionGrants = actions;
    }
  });
  if (from === mode) return { team: team.name, from, to: mode, changed: false };
  try {
    notes.apply(id, { decisions: { add: [approvalNote(from, mode, dropped)] } });
  } catch (error) {
    options.log?.(`approval mode of ${team.name} is ${mode} now; the team note was not written: ${(error as Error).message}`);
  }
  return { team: team.name, from, to: mode, changed: true };
}
