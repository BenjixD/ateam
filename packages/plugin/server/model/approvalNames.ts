// The approval modes and their names (design 6.3). The one place that knows the old names: a charter or a command line that says
// `approve-all`, `orchestrator-only` or `everywhere` is read as the mode it was renamed to; nothing else writes them any more.

/** Who a member's permission request goes to: nobody (`never-ask`), the user only for the orchestrator and outside services (`ask-outside`), the user always (`ask-always`). */
export type ApprovalMode = 'never-ask' | 'ask-outside' | 'ask-always';

export const APPROVAL_MODES = ['never-ask', 'ask-outside', 'ask-always'] as const satisfies readonly ApprovalMode[];

/** The names the modes had before the rename, and what each is now. Still accepted wherever a mode is read; never written. */
export const APPROVAL_ALIASES = { 'approve-all': 'never-ask', 'orchestrator-only': 'ask-outside', everywhere: 'ask-always' } as const satisfies Record<string, ApprovalMode>;

/** What the user reads for each mode: the label and the one-line meaning, in plain words about who is asked. */
export const APPROVAL_TEXT: Record<ApprovalMode, { label: string; meaning: string }> = {
  'never-ask': { label: 'Never ask me', meaning: 'Members run everything without asking you; only posting to outside services still does.' },
  'ask-outside': { label: 'Ask me only for outside services', meaning: 'Members run routine work on their own; you are asked for the orchestrator\'s prompts and for outside services (Slack, Jira, ...).' },
  'ask-always': { label: 'Ask me for everything', meaning: 'Every request goes to you, members\' too (a folder that is the member\'s own excepted).' },
};

/** A mode as written (new name or old): the mode it means, or undefined for anything else. */
export function readApproval(value: unknown): ApprovalMode | undefined {
  if (typeof value !== 'string') return undefined;
  if ((APPROVAL_MODES as readonly string[]).includes(value)) return value as ApprovalMode;
  return (APPROVAL_ALIASES as Record<string, ApprovalMode>)[value];
}

/** Either spelling of a mode, for what a person or an old client types. */
export type ApprovalSpelling = ApprovalMode | keyof typeof APPROVAL_ALIASES;
