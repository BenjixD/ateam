// The permission mode: the sidebar row that names the team's approval mode, the modal that lists the modes, and the call that changes it.
// The mode is the charter's `approval` (read from team.json by `locate`); the change goes through `agent-teams team approval`, which asks the
// plugin in the daemon to set it (so the next request a member raises is decided under it) and to note it in the team's notes.
import { exec, plainReason, type Exec } from './actions';
import { APPROVAL_MODES, type ApprovalMode, type TeamRef } from './locate';

export const MODE_TEXT: Record<ApprovalMode, { title: string; short: string; description: string }> = {
  'orchestrator-only': { title: 'Orchestrator only', short: 'orchestrator-only', description: 'Members\' routine requests are answered by the plugin; only the orchestrator\'s own prompts and outside posts come to you.' },
  everywhere: { title: 'Everywhere', short: 'everywhere', description: 'Every request goes to you: members\' too, except a folder that is their own.' },
  'approve-all': { title: 'Approve all', short: 'approve-all', description: 'Every request but an outside post is allowed without asking you. Revisions of a goal\'s ascertained directive apply at once.' },
};

/** The row's right edge: the mode in the words the charter uses; `(default)` while the team has no charter and the plugin assumes the safe mode. */
export const approvalRow = (approval: ApprovalMode | undefined): { glyph: string; label: string; right: string; tone: 'base' | 'warn' | 'muted' } => ({
  glyph: '◈',
  label: 'Permissions',
  right: approval ? MODE_TEXT[approval].short : `${MODE_TEXT['orchestrator-only'].short} (default)`,
  tone: approval === 'approve-all' ? 'warn' : approval ? 'base' : 'muted',
});

/** The modal's list: every mode with what it means; the current one is marked (`current` of the select is that mode's value). */
export const approvalOptions = (current: ApprovalMode | undefined): Array<{ title: string; value: ApprovalMode; description: string; footer?: string }> =>
  APPROVAL_MODES.map(mode => ({ title: MODE_TEXT[mode].title, value: mode, description: MODE_TEXT[mode].description, ...((current ?? 'orchestrator-only') === mode ? { footer: 'current' } : {}) }));

/** What the confirmation before approve-all says. */
export const approveAllMessage = (team: string): string =>
  `Team ${team} will let every member request through without asking you (an outside post still asks). It applies at once, to the next request, and is noted in Team notes.`;

/** What the user is told after a change: the plugin's one-line result, or why nothing changed. */
export interface ApprovalResult { team: string; from: ApprovalMode; to: ApprovalMode; changed: boolean }

/** `agent-teams team approval <team> <mode> [--yes] --json`; `yes` is the user's yes to approve-all, asked for by the caller first. */
export async function setApproval(team: string, mode: ApprovalMode, yes: boolean, options: { agentTeamsCli?: string; run?: Exec } = {}): Promise<ApprovalResult> {
  const run = options.run ?? exec;
  const stdout = await run(options.agentTeamsCli ?? 'agent-teams', ['team', 'approval', team, mode, ...(yes ? ['--yes'] : []), '--json']);
  try {
    const parsed = JSON.parse(stdout.trim().split('\n').pop() ?? '') as Partial<ApprovalResult>;
    if (parsed.to !== mode) throw new Error('unexpected');
    return { team: parsed.team ?? team, from: parsed.from ?? mode, to: mode, changed: parsed.changed !== false };
  } catch {
    return { team, from: mode, to: mode, changed: true };
  }
}

export const approvalToast = (result: ApprovalResult): string =>
  result.changed ? `Permission mode: ${result.from} → ${result.to}. It applies to the next request.` : `Permission mode is already ${result.to}.`;

export const approvalFailure = (error: unknown): string => `Could not change the permission mode: ${plainReason(error instanceof Error ? error.message : String(error))}.`;

export interface ChangeApprovalInput {
  team: Pick<TeamRef, 'id' | 'name' | 'approval'>;
  /** The modal: the mode the user chose, or undefined when they closed it. */
  select: (current: ApprovalMode | undefined) => Promise<ApprovalMode | undefined>;
  /** The confirmation before approve-all. */
  confirm: (message: string) => Promise<boolean>;
  agentTeamsCli?: string;
  run?: Exec;
}

/** The whole click: modal, the confirmation approve-all asks for, then the change. Resolves to what to tell the user, or undefined when they backed out. */
export async function changeApproval(input: ChangeApprovalInput): Promise<ApprovalResult | undefined> {
  const chosen = await input.select(input.team.approval);
  if (!chosen) return undefined;
  if (chosen === (input.team.approval ?? 'orchestrator-only')) return { team: input.team.name, from: chosen, to: chosen, changed: false };
  if (chosen === 'approve-all' && !(await input.confirm(approveAllMessage(input.team.name)))) return undefined;
  return setApproval(input.team.id, chosen, chosen === 'approve-all', { agentTeamsCli: input.agentTeamsCli, run: input.run });
}
