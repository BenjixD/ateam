// The approval modes and their names (design 6.3). The one place that knows the old names: a charter or a command line that says
// `autopilot`, `approve-all`, `orchestrator-only` or `everywhere` is read as the mode it was renamed to; nothing else writes them any more.

/** Who a member's permission request goes to: nobody (`automatic`), the user only for the orchestrator and outside services (`supervised`), the user always (`manual`). */
export type ApprovalMode = 'automatic' | 'supervised' | 'manual';

export const APPROVAL_MODES = ['automatic', 'supervised', 'manual'] as const satisfies readonly ApprovalMode[];

/** The names the modes had before the rename, and what each is now. Still accepted wherever a mode is read; never written. */
export const APPROVAL_ALIASES = { autopilot: 'automatic', 'approve-all': 'automatic', 'orchestrator-only': 'supervised', everywhere: 'manual' } as const satisfies Record<string, ApprovalMode>;

/** What the user reads for each mode: the label and the one-line meaning, in plain words about who is asked. */
export const APPROVAL_TEXT: Record<ApprovalMode, { label: string; meaning: string }> = {
  automatic: { label: 'Automatic', meaning: '(auto approvals)' },
  supervised: { label: 'Supervised', meaning: '(auto approvals for members only)' },
  manual: { label: 'Manual', meaning: '(manual approvals needed)' },
};

/** A mode as written (new name or old): the mode it means, or undefined for anything else. */
export function readApproval(value: unknown): ApprovalMode | undefined {
  if (typeof value !== 'string') return undefined;
  if ((APPROVAL_MODES as readonly string[]).includes(value)) return value as ApprovalMode;
  return (APPROVAL_ALIASES as Record<string, ApprovalMode>)[value];
}

/** Either spelling of a mode, for what a person or an old client types. */
export type ApprovalSpelling = ApprovalMode | keyof typeof APPROVAL_ALIASES;
