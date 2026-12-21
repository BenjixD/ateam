// The team's approval mode, changed while it runs (G6 C10): the sidebar's "permission mode" modal calls `agent-teams team approval`, which asks
// the plugin in the daemon to do it here. The mode lives in the charter and `rulesOf(team.charter)` reads it from the store on every request, so
// the next request a member raises is decided under the new mode. The change is recorded as a team note (the sidebar's "Team notes").
import { z } from 'zod';
import { defineRpc } from '@getpaseo/plugin';
import { APPROVAL_ALIASES, APPROVAL_MODES, readApproval, type ApprovalMode, type ApprovalSpelling } from '../model';
import type { TeamStore } from './store';
import type { TeamNotes } from './teamState';

const modeSchema = z.enum(['automatic', 'supervised', 'manual']);
const wireModeSchema = z.enum(['automatic', 'supervised', 'manual', 'autopilot']);
/** The old names still arrive from an older client or a person typing them. */
const spellingSchema = z.enum([...APPROVAL_MODES, ...(Object.keys(APPROVAL_ALIASES) as Array<keyof typeof APPROVAL_ALIASES>)]);

/** `agent-teams team approval <team> <mode>` (what choosing a mode in the sidebar's modal runs). */
export const setApprovalRpc = defineRpc({
  name: 'team.approval',
  input: z.object({
    project: z.string().min(1),
    mode: spellingSchema,
    /** The user's yes to automatic, asked for in the modal before the call: automatic is not set without it. */
    confirmAutomatic: z.boolean().optional(),
    /** The field an older client sends (the mode was `autopilot`): read as `confirmAutomatic`. */
    confirmAutopilot: z.boolean().optional(),
    /** The client sends 2 (names the mode `automatic`); a request without it comes from an older client, which is answered in the old name (`legacyReply`). */
    names: z.literal(2).optional(),
  }),
  output: z.object({ team: z.string(), from: wireModeSchema, to: wireModeSchema, changed: z.boolean() }),
});
export interface ApprovalChange { team: string; from: ApprovalMode; to: ApprovalMode; changed: boolean }

/** The reply a client can parse: one that sends `names: 2` gets `automatic`; an older one (no `names`) knows only `autopilot`. */
export const replyTo = (change: ApprovalChange, names: 2 | undefined): z.output<typeof setApprovalRpc.output> => names === 2 ? change : ({
  ...change,
  from: change.from === 'automatic' ? 'autopilot' : change.from,
  to: change.to === 'automatic' ? 'autopilot' : change.to,
});

/** What `PermissionPolicy.keepAuto` writes as the anchor of a grant the plugin gave on its own (the user did not say it); a test pins it. */
export const PLUGIN_GRANT_ANCHOR = 'allowed by the plugin for the orchestrator';

/** The note the team keeps of a change: who sees it in "Team notes" knows what governs requests now, and from when. */
export const approvalNote = (from: ApprovalMode, to: ApprovalMode, dropped = 0): string =>
  `Approval mode changed from ${from} to ${to} by the user, from the sidebar; it governs every request raised from now on.${dropped ? ` ${dropped} allow${dropped === 1 ? '' : 's'} the plugin had kept on its own for members ${dropped === 1 ? 'was' : 'were'} dropped, so those requests ask the user again.` : ''}`;

/**
 * Sets the team's approval mode and records it. Refuses (nothing changes) for an unknown or ended team, a team with no charter (the mode
 * is the charter's: approve a team first) and automatic without the user's yes. The same mode again changes and records nothing.
 */
export function setApprovalMode(store: TeamStore, notes: Pick<TeamNotes, 'apply'>, project: string, spelling: ApprovalSpelling, options: { confirmAutomatic?: boolean; log?: (message: string) => void } = {}): ApprovalChange {
  const mode = readApproval(spelling);
  if (!mode) throw new Error(`The mode is ${APPROVAL_MODES.join(', ')} (not "${spelling}").`);
  const id = store.idOf(project);
  const team = store.get(id);
  if (!team) throw new Error(`No team ${project}: it has not been started on this machine.`);
  if (team.endedAt) throw new Error(`Team ${team.name} has ended: its approval mode cannot be changed.`);
  if (!team.charter) throw new Error(`Team ${team.name} has no approved charter yet, so no mode to change: approve a team first.`);
  if (mode === 'automatic' && !options.confirmAutomatic) throw new Error('automatic lets every member request through without asking: it needs the user\'s yes (confirmAutomatic).');
  let from: ApprovalMode = readApproval(team.charter.approval) ?? team.charter.approval;
  let dropped = 0;
  store.update(id, current => {
    if (!current.charter) throw new Error(`Team ${current.name} has no approved charter yet, so no mode to change: approve a team first.`);
    from = readApproval(current.charter.approval) ?? current.charter.approval;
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
