// Fills a member launch entry from the charter member it names.
import { readTextFile } from '../shared';
import { type Provider, type ApprovalMode, type Charter, destinationsBrief, type ResumeInfo, type RoleKind, WORKERS_DONT_ORCHESTRATE } from '../projects';

/** The fields of a launch entry that the team decides. */
interface MemberSpec {
  /** A charter member id (`coder-1`): its role, model, provider and worktree fill what the entry leaves out. */
  member?: string;
  /** Wants its own git worktree. */
  worktree?: boolean;
  projectId?: string;
  label?: string;
  role?: string;
  roleKind?: RoleKind;
  model?: string;
  /** The Paseo provider; the charter member's, else the orchestrator's. */
  provider?: Provider;
  approval?: ApprovalMode;
  resume?: ResumeInfo;
  brief?: string;
  briefFile?: string;
}

/**
 * The entry with the charter member's values filled in (what the entry says wins): label, role, kind, model,
 * provider (the charter member's, else the orchestrator's), worktree, and the member's base context put at the top of its brief. A retired member comes back with
 * its `resume` (its brief is not typed again). The communicator's brief ends with the destinations it may post to, or says it only drafts. Any entry of a project with a charter gets the charter's approval
 * mode. Throws for a member the charter does not list.
 */
export function expandMember<T extends MemberSpec>(entry: T, team?: { charter?: Charter }, orchestratorProvider?: Provider): T {
  const charter = team?.charter;
  if (!entry.member) return charter ? { ...entry, approval: entry.approval ?? charter.approval } : entry;
  if (!charter) throw new Error(`member "${entry.member}" needs a team with an approved charter.`);
  const member = charter.members.find(m => m.label === entry.member);
  if (!member) throw new Error(`Unknown team member "${entry.member}". The team ${charter.template} has: ${charter.members.map(m => m.label).join(', ')}.`);

  const resume = member.state === 'retired' ? member.resume : undefined;
  const label = entry.label ?? member.label;
  const role = entry.role ?? member.role;
  const expanded: T = {
    ...entry,
    label,
    role,
    roleKind: entry.roleKind ?? member.kind,
    model: entry.model ?? member.model,
    ...(entry.provider ?? member.provider ?? orchestratorProvider ? { provider: entry.provider ?? member.provider ?? orchestratorProvider } : {}),
    worktree: entry.worktree ?? member.worktree,
    approval: entry.approval ?? charter.approval,
    ...(resume ? { resume } : {}),
  };
  // The communicator's brief always says where it may post, or that it may not.
  const destinations = member.kind === 'communicator' ? destinationsBrief(charter.destinations) : undefined;
  if ((member.context || destinations) && !resume) {
    const given = entry.briefFile ? readTextFile(entry.briefFile, 'promptFile') : entry.brief?.trim();
    const parts = given
      ? [member.context, given]
      : [`You are {{label}} on {{projectName}}: {{role}}. Read {{teamFile}} first. ${WORKERS_DONT_ORCHESTRATE}`, member.context];
    expanded.brief = [...parts, destinations].filter(Boolean).join('\n\n');
    expanded.briefFile = undefined;
  }
  return expanded;
}
