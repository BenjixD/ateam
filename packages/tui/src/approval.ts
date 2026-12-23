// The permission mode: the sidebar row that names the team's approval mode, the modal that lists the modes, and the call that changes it.
// The mode is the charter's `approval` (read from team.json by `locate`); the change goes through `agent-teams team approval`, which asks the
// plugin in the daemon to set it (so the next request a member raises is decided under it) and to note it in the team's notes.
import { exec, plainReason, type Exec } from './actions';
import { defaultCli } from './cli';
import { APPROVAL_MODES, APPROVAL_RANK, APPROVAL_TEXT, readApproval, type ApprovalMode } from './approvalNames';
import type { TeamRef } from './locate';

/** The mode the plugin assumes while a team has no charter. */
const DEFAULT_MODE: ApprovalMode = 'supervised';

/** The sidebar row: `Permissions` and the mode's label; `(default)` after it while the team has no charter. */
export const approvalRow = (approval: ApprovalMode | undefined): { glyph: string; label: string; right: string; tone: 'base' | 'warn' | 'muted' } => ({
  glyph: '◈',
  label: 'Permissions',
  right: approval ? APPROVAL_TEXT[approval].label : `${APPROVAL_TEXT[DEFAULT_MODE].label} (default)`,
  tone: approval === 'autopilot' ? 'warn' : approval ? 'base' : 'muted',
});

/** The modal's list: every mode with its label and one-line meaning; the current one is marked (`current` of the select is that mode's value). */
export const approvalOptions = (current: ApprovalMode | undefined): Array<{ title: string; value: ApprovalMode; description: string; footer?: string }> =>
  APPROVAL_MODES.map(mode => ({ title: APPROVAL_TEXT[mode].label, value: mode, description: APPROVAL_TEXT[mode].meaning, ...((current ?? DEFAULT_MODE) === mode ? { footer: 'current' } : {}) }));

/** What a widening is answered with: the daemon only makes a change to a stricter mode, because only the user's own words widen what members may do. */
export const widenMessage = (mode: ApprovalMode): string =>
  `Widening the permissions needs your own words: tell the orchestrator "set permissions to ${mode}" in this session. It asks you to confirm and applies it.`;

/** What the user is told after a change: the plugin's one-line result, or why nothing changed. */
export interface ApprovalResult { team: string; from: ApprovalMode; to: ApprovalMode; changed: boolean }

/** `ateam team approval <team> <mode> --json`: a change to a stricter mode. */
export async function setApproval(team: string, mode: ApprovalMode, options: { agentTeamsCli?: string; run?: Exec } = {}): Promise<ApprovalResult> {
  const run = options.run ?? exec;
  const stdout = await run(options.agentTeamsCli ?? defaultCli(), ['team', 'approval', team, mode, '--json']);
  try {
    const parsed = JSON.parse(stdout.trim().split('\n').pop() ?? '') as Partial<ApprovalResult>;
    if (readApproval(parsed.to) !== mode) throw new Error('unexpected');
    return { team: parsed.team ?? team, from: readApproval(parsed.from) ?? mode, to: mode, changed: parsed.changed !== false };
  } catch {
    return { team, from: mode, to: mode, changed: true };
  }
}

export const approvalToast = (result: ApprovalResult): string =>
  result.changed ? `Permissions are now "${APPROVAL_TEXT[result.to].label}". It applies to the next request.` : `Permissions are already "${APPROVAL_TEXT[result.to].label}".`;

export const approvalFailure = (error: unknown): string => `Could not change the permission mode: ${plainReason(error instanceof Error ? error.message : String(error))}.`;

export interface ChangeApprovalInput {
  team: Pick<TeamRef, 'id' | 'name' | 'approval'>;
  /** The modal: the mode the user chose, or undefined when they closed it. */
  select: (current: ApprovalMode | undefined) => Promise<ApprovalMode | undefined>;
  agentTeamsCli?: string;
  run?: Exec;
}

/** The whole click: modal, then the change when it only tightens; a widening is refused with where to go instead. Resolves to what to tell the user, or undefined when they backed out. */
export async function changeApproval(input: ChangeApprovalInput): Promise<ApprovalResult | undefined> {
  const chosen = await input.select(input.team.approval);
  if (!chosen) return undefined;
  if (chosen === (input.team.approval ?? DEFAULT_MODE)) return { team: input.team.name, from: chosen, to: chosen, changed: false };
  if (APPROVAL_RANK[chosen] > APPROVAL_RANK[input.team.approval ?? DEFAULT_MODE]) throw new Error(widenMessage(chosen));
  return setApproval(input.team.id, chosen, { agentTeamsCli: input.agentTeamsCli, run: input.run });
}
