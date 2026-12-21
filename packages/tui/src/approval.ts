// The permission mode: the sidebar row that names the team's approval mode, the modal that lists the modes, and the call that changes it.
// The mode is the charter's `approval` (read from team.json by `locate`); the change goes through `agent-teams team approval`, which asks the
// plugin in the daemon to set it (so the next request a member raises is decided under it) and to note it in the team's notes.
import { exec, plainReason, type Exec } from './actions';
import { APPROVAL_MODES, APPROVAL_TEXT, readApproval, type ApprovalMode } from './approvalNames';
import type { TeamRef } from './locate';

/** The mode the plugin assumes while a team has no charter. */
const DEFAULT_MODE: ApprovalMode = 'ask-outside';

/** The sidebar row: the mode's label in plain words about who is asked (the whole row, so it fits the sidebar); `(default)` while the team has no charter. */
export const approvalRow = (approval: ApprovalMode | undefined): { glyph: string; label: string; right: string; tone: 'base' | 'warn' | 'muted' } => ({
  glyph: '◈',
  label: approval ? APPROVAL_TEXT[approval].label : `${APPROVAL_TEXT[DEFAULT_MODE].label} (default)`,
  right: '',
  tone: approval === 'never-ask' ? 'warn' : approval ? 'base' : 'muted',
});

/** The modal's list: every mode with its label and one-line meaning; the current one is marked (`current` of the select is that mode's value). */
export const approvalOptions = (current: ApprovalMode | undefined): Array<{ title: string; value: ApprovalMode; description: string; footer?: string }> =>
  APPROVAL_MODES.map(mode => ({ title: APPROVAL_TEXT[mode].label, value: mode, description: APPROVAL_TEXT[mode].meaning, ...((current ?? DEFAULT_MODE) === mode ? { footer: 'current' } : {}) }));

/** What the confirmation before never-ask says. */
export const neverAskMessage = (team: string): string =>
  `Team ${team} will run everything without asking you (an outside post still asks). It applies at once, to the next request, and is noted in Team notes.`;

/** What the user is told after a change: the plugin's one-line result, or why nothing changed. */
export interface ApprovalResult { team: string; from: ApprovalMode; to: ApprovalMode; changed: boolean }

/** `agent-teams team approval <team> <mode> [--yes] --json`; `yes` is the user's yes to never-ask, asked for by the caller first. */
export async function setApproval(team: string, mode: ApprovalMode, yes: boolean, options: { agentTeamsCli?: string; run?: Exec } = {}): Promise<ApprovalResult> {
  const run = options.run ?? exec;
  const stdout = await run(options.agentTeamsCli ?? 'agent-teams', ['team', 'approval', team, mode, ...(yes ? ['--yes'] : []), '--json']);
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
  /** The confirmation before never-ask. */
  confirm: (message: string) => Promise<boolean>;
  agentTeamsCli?: string;
  run?: Exec;
}

/** The whole click: modal, the confirmation never-ask asks for, then the change. Resolves to what to tell the user, or undefined when they backed out. */
export async function changeApproval(input: ChangeApprovalInput): Promise<ApprovalResult | undefined> {
  const chosen = await input.select(input.team.approval);
  if (!chosen) return undefined;
  if (chosen === (input.team.approval ?? DEFAULT_MODE)) return { team: input.team.name, from: chosen, to: chosen, changed: false };
  if (chosen === 'never-ask' && !(await input.confirm(neverAskMessage(input.team.name)))) return undefined;
  return setApproval(input.team.id, chosen, chosen === 'never-ask', { agentTeamsCli: input.agentTeamsCli, run: input.run });
}
