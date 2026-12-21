// The approval modes and their names, as the plugin has them (packages/plugin/server/model/approvalNames.ts; the TUI does not import the plugin).
// A team.json that still says an old name is read as the mode it was renamed to.

/** Who a member's permission request goes to: nobody (`never-ask`), the user only for the orchestrator and outside services (`ask-outside`), the user always (`ask-always`). */
export type ApprovalMode = 'never-ask' | 'ask-outside' | 'ask-always';

/** In the order the modal lists them. */
export const APPROVAL_MODES: readonly ApprovalMode[] = ['ask-outside', 'ask-always', 'never-ask'];

/** The names the modes had before the rename, and what each is now. */
export const APPROVAL_ALIASES: Record<string, ApprovalMode> = { 'approve-all': 'never-ask', 'orchestrator-only': 'ask-outside', everywhere: 'ask-always' };

/** What the user reads for each mode: the label and the one-line meaning. */
export const APPROVAL_TEXT: Record<ApprovalMode, { label: string; meaning: string }> = {
  'never-ask': { label: 'Never ask me', meaning: 'Members run everything without asking you; only posting to outside services still does.' },
  'ask-outside': { label: 'Ask me only for outside services', meaning: 'Members run routine work on their own; you are asked for the orchestrator\'s prompts and for outside services (Slack, Jira, ...).' },
  'ask-always': { label: 'Ask me for everything', meaning: 'Every request goes to you, members\' too (a folder that is the member\'s own excepted).' },
};

/** A mode as written (new name or old): the mode it means, or undefined for anything else. */
export function readApproval(value: unknown): ApprovalMode | undefined {
  if (typeof value !== 'string') return undefined;
  if ((APPROVAL_MODES as readonly string[]).includes(value)) return value as ApprovalMode;
  return APPROVAL_ALIASES[value];
}
