// The approved team of a project (its charter): built from a template, and the state of its members.
import { type Charter, type CharterMemberState, currentRules, describeDestinationChanges, type ResumeInfo, type RosterMember } from '../model';
import type { Template, TemplateMember } from './format';

/** What a draft changed against the template it was copied from, one short phrase each. */
function describeChanges(base: Template, draft: Template): string[] {
  const changes: string[] = [];
  const groupsOf = (t: Template) => {
    const groups = new Map<string, TemplateMember[]>();
    for (const member of t.members) groups.set(member.group, [...(groups.get(member.group) ?? []), member]);
    return groups;
  };
  const before = groupsOf(base);
  const after = groupsOf(draft);
  for (const [group, was] of before) {
    const now = after.get(group);
    if (!now) changes.push(`${was.length} ${group} removed`);
    else if (now.length < was.length) changes.push(`${was.length - now.length} ${group} removed`);
    else if (now.length > was.length) changes.push(`${now.length - was.length} ${group} added`);
  }
  for (const [group, now] of after) {
    const was = before.get(group);
    if (!was) { changes.push(`${now.length} ${group} added`); continue; }
    for (const key of ['model', 'provider', 'worktree', 'repo', 'host', 'cwd', 'start', 'retire'] as const) {
      if (was[0][key] !== now[0][key]) changes.push(`${group} ${key}: ${was[0][key] ?? 'default'} → ${now[0][key] ?? 'default'}`);
    }
  }
  if (base.repo !== draft.repo) changes.push(`repo: ${base.repo ?? 'none'} → ${draft.repo ?? 'none'}`);
  for (const key of ['approval', 'retire', 'external'] as const) {
    if (base[key] !== draft[key]) changes.push(`${key}: ${base[key]} → ${draft[key]}`);
  }
  if (base.externalTools.join() !== draft.externalTools.join()) changes.push(`external-tools: ${base.externalTools.join(', ') || 'none'} → ${draft.externalTools.join(', ') || 'none'}`);
  if (base.externalRead.join() !== draft.externalRead.join()) changes.push(`external-read: ${base.externalRead.join(', ') || 'none'} → ${draft.externalRead.join(', ') || 'none'}`);
  changes.push(...describeDestinationChanges(base.destinations, draft.destinations));
  return changes;
}

/** The charter the user approves: the template's settings and members, all `planned`, with what a draft changed. */
export function buildCharter(template: Template, base?: Template, approvedAt: string = new Date().toISOString()): Charter {
  const changes = base ? describeChanges(base, template) : [];
  return {
    template: template.name,
    approval: template.approval,
    retire: template.retire,
    external: template.external,
    externalTools: template.externalTools,
    externalRead: template.externalRead,
    ...(template.repo ? { repo: template.repo } : {}),
    ...(Object.keys(template.destinations).length ? { destinations: template.destinations } : {}),
    ...(template.rules ? { rules: currentRules(template.rules) } : {}),
    ...(changes.length ? { changes } : {}),
    approvedAt,
    members: template.members.map(m => ({
      label: m.label,
      role: m.role,
      ...(m.kind ? { kind: m.kind } : {}),
      ...(m.model ? { model: m.model } : {}),
      ...(m.provider ? { provider: m.provider } : {}),
      worktree: m.worktree,
      ...(m.repo ? { repo: m.repo } : {}),
      ...(m.host ? { host: m.host } : {}),
      ...(m.cwd ? { cwd: m.cwd } : {}),
      checks: m.checks,
      ...(m.talksTo.length ? { talksTo: m.talksTo } : {}),
      start: m.start,
      ...(m.retire ? { retire: m.retire } : {}),
      ...(m.context ? { context: m.context } : {}),
      state: 'planned' as const,
    })),
  };
}

/**
 * Records that a charter member is `active` (launched or added), `retired` (removed or closed, with the `resume`
 * info to come back with; going `active` clears it) or `planned`. `launched` is the Paseo agent that runs it: an
 * active member takes its `serverId`, `agentId` and pane; a retired one keeps the pair (its identity) and loses
 * the pane. A member the charter does not list, launched or added with `launched`, is appended to it as active.
 * Changes `charter` in place; the caller saves it.
 */
export function markCharterMember(charter: Charter, label: string, state: CharterMemberState, resume?: ResumeInfo, launched?: RosterMember): void {
  const member = charter.members.find(m => m.label === label);
  if (member) {
    member.state = state;
    if (state === 'active') delete member.startFailure;
    if (state === 'retired') {
      if (resume) member.resume = resume;
      delete member.paneSessionId;
    } else if (state === 'active') {
      delete member.resume;
      if (launched) {
        member.serverId = launched.serverId;
        member.agentId = launched.agentId;
        if (launched.paneSessionId) member.paneSessionId = launched.paneSessionId;
        else delete member.paneSessionId;
        if (launched.worktree) member.checkout = launched.worktree;
      }
    }
  } else if (launched && state === 'active') {
    charter.members.push({
      label: label,
      role: launched.role ?? '',
      ...(launched.roleKind ? { kind: launched.roleKind } : {}),
      ...(launched.model ? { model: launched.model } : {}),
      ...(isProvider(launched.provider) ? { provider: launched.provider } : {}),
      worktree: false,
      checks: [],
      start: 'now',
      state: 'active',
      serverId: launched.serverId,
      agentId: launched.agentId,
      ...(launched.paneSessionId ? { paneSessionId: launched.paneSessionId } : {}),
      ...(launched.worktree ? { checkout: launched.worktree } : {}),
    });
  }
}

const isProvider = (value: string): value is 'claude' | 'opencode' | 'codex' => value === 'claude' || value === 'opencode' || value === 'codex';

/** Records that a launch of a planned member did not start, with the model it was given and why. Changes `charter` in place. */
export function recordStartFailure(charter: Charter, label: string, reason: string, at: string): void {
  const member = charter.members.find(m => m.label === label);
  if (!member || member.state !== 'planned') return;
  member.startFailure = { ...(member.model ? { model: member.model } : {}), ...(member.provider ? { provider: member.provider } : {}), reason: reason.slice(0, 300), at };
}
