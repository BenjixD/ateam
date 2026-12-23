// The approval modes and their names, as the plugin has them (packages/plugin/server/model/approvalNames.ts; the TUI does not import the plugin).
// A team.json that still says an old name is read as the mode it was renamed to.

/** Who a member's permission request goes to: nobody (`autopilot`), the user only for the orchestrator and outside services (`supervised`), the user always (`manual`). */
export type ApprovalMode = 'autopilot' | 'supervised' | 'manual';

/** In the order the modal lists them. */
export const APPROVAL_MODES: readonly ApprovalMode[] = ['autopilot', 'supervised', 'manual'];

/** A mode as stored in a team.json: `readApproval`, and also `automatic`, which a short-lived build wrote for `autopilot`. Never for text a person or a tool types. */
export function readStoredApproval(value: unknown): ApprovalMode | undefined {
  return value === 'automatic' ? 'autopilot' : readApproval(value);
}

/** The modes from the strictest up: a change to a higher one widens what members may do without asking. */
export const APPROVAL_RANK: Record<ApprovalMode, number> = { manual: 0, supervised: 1, autopilot: 2 };

/** The names the modes had before the rename, and what each is now. */
export const APPROVAL_ALIASES: Record<string, ApprovalMode> = { 'approve-all': 'autopilot', 'orchestrator-only': 'supervised', everywhere: 'manual' };

/** What the user reads for each mode: the label and the one-line meaning. */
export const APPROVAL_TEXT: Record<ApprovalMode, { label: string; meaning: string }> = {
  autopilot: { label: 'Autopilot', meaning: '(auto approvals)' },
  supervised: { label: 'Supervised', meaning: '(auto approvals for members only)' },
  manual: { label: 'Manual', meaning: '(manual approvals needed)' },
};

/** A mode as written (new name or old): the mode it means, or undefined for anything else. */
export function readApproval(value: unknown): ApprovalMode | undefined {
  if (typeof value !== 'string') return undefined;
  if ((APPROVAL_MODES as readonly string[]).includes(value)) return value as ApprovalMode;
  return APPROVAL_ALIASES[value];
}
