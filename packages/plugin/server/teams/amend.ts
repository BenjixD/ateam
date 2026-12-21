// A change to an approved charter: add, remove or change a member, or replace a running one with a new agent. Only the members and
// their fields change; the team's approval mode, outside-posting rules and destinations are not here, so an amendment cannot widen them.
import { type Provider, type Charter, type CharterMember, inferRoleKind, parseRoleKind, readRetire, type Retire } from '../model';
import { isAnthropicModel } from './format';

export const OPS = ['add', 'remove', 'change', 'replace'] as const;
export type AmendOp = (typeof OPS)[number];

/** The most changes one amendment can carry: more is a new team, put to the user as one. */
export const MAX_CHANGES = 6;
const PROVIDERS: readonly Provider[] = ['claude', 'opencode', 'codex'];

export interface Change {
  op: AmendOp;
  /** The member's id (`reviewer-opus`). A new member's id may not end in `-<number>`. */
  id: string;
  role?: string;
  kind?: string;
  /** An empty string clears it: the default worker model. */
  model?: string;
  provider?: string;
  worktree?: boolean;
  repo?: string;
  checks?: string[];
  talksTo?: string[];
  start?: 'now' | 'on-demand';
  /** `close` is the old name of `auto`, still read. */
  retire?: Retire | 'close';
  context?: string;
}

export interface Amended {
  /** One short phrase per change, for the charter's record. */
  summary: string[];
  /** Members added: planned, to be started with launch_member. */
  added: string[];
  /** Running members to replace with a new agent that takes the charter's new settings. */
  replace: string[];
  /** Members changed in place. */
  changed: string[];
  removed: string[];
  notes: string[];
}

const compatible = (provider: string, model: string | undefined): string | undefined => {
  if (!model) return undefined;
  if (provider === 'claude' && !isAnthropicModel(model)) return `provider claude can't run "${model}": use opencode for a non-Anthropic model`;
  if (provider === 'codex' && /^(claude|anthropic\/|sonnet|opus|haiku)/i.test(model)) return `provider codex can't run "${model}": use claude or opencode for an Anthropic model`;
  return undefined;
};

/**
 * The provider a member runs on after its model or provider changed: the one given, else the one it has while it still fits the model, else
 * opencode for a model Claude Code cannot run. Throws when the given pair cannot work.
 */
function providerFor(given: string | undefined, current: Provider | undefined, model: string | undefined, id: string): Provider | undefined {
  if (given !== undefined && !PROVIDERS.includes(given as Provider)) throw new Error(`${id}: provider must be ${PROVIDERS.join(', ')} (not "${given}")`);
  if (given) {
    const problem = compatible(given, model);
    if (problem) throw new Error(`${id}: ${problem}`);
    return given as Provider;
  }
  if (!current) return model && !isAnthropicModel(model) ? 'opencode' : undefined;
  return compatible(current, model) ? 'opencode' : current;
}

const ID = /^[a-z][a-z0-9-]*$/;

/**
 * Applies `changes` to `charter` in place, in order, and says what happened. Throws, with the charter possibly half changed, at the
 * first change that cannot be made: callers pass a copy and keep it only when nothing threw. `roster`: the labels of the members
 * that have an agent on the team, running or not (the orchestrator's included).
 */
export function amendCharter(charter: Charter, roster: ReadonlySet<string>, changes: readonly Change[]): Amended {
  if (changes.length === 0) throw new Error('No changes given.');
  if (changes.length > MAX_CHANGES) throw new Error(`At most ${MAX_CHANGES} changes in one amendment: a bigger change is a new team, put to the user as one.`);
  const out: Amended = { summary: [], added: [], replace: [], changed: [], removed: [], notes: [] };
  const find = (id: string) => charter.members.find(m => m.label === id);
  const need = (id: string, op: string): CharterMember => {
    const member = find(id);
    if (!member) throw new Error(`${op}: the charter has no member "${id}" (it has ${charter.members.map(m => m.label).join(', ')}).`);
    return member;
  };
  const touched = new Set<string>();
  const existing = (ids: string[], own: string): string[] => {
    const unknown = ids.filter(id => id === own || !find(id));
    if (unknown.length) throw new Error(`${own}: ${unknown.join(', ')} ${unknown.length === 1 ? 'is' : 'are'} not (other) members of the charter.`);
    return ids;
  };

  for (const change of changes) {
    const { id } = change;
    if (touched.has(id)) throw new Error(`${id} appears twice: one change per member.`);
    touched.add(id);
    if (change.op === 'add') {
      if (find(id) || roster.has(id)) throw new Error(`add: ${id} is already on the team.`);
      if (!ID.test(id) || /-\d+$/.test(id)) throw new Error(`add: "${id}" is not a usable member id (lower case letters, digits and dashes, not ending in -<number>).`);
      const role = change.role?.trim();
      if (!role) throw new Error(`add ${id}: give its role, one line.`);
      const kind = change.kind ? parseRoleKind(change.kind) : inferRoleKind(id, role);
      if (change.kind && (!kind || kind === 'orchestrator')) throw new Error(`add ${id}: kind "${change.kind}" is not one of developer, research, reviewer, communicator, watcher.`);
      const model = change.model?.trim() || undefined;
      const provider = providerFor(change.provider, undefined, model, id);
      const talksTo = change.talksTo?.length ? existing(change.talksTo, id) : undefined;
      charter.members.push({
        label: id, role, ...(kind ? { kind } : {}), ...(model ? { model } : {}), ...(provider ? { provider } : {}),
        worktree: change.worktree ?? false, ...(change.repo ? { repo: change.repo } : {}),
        checks: existing(change.checks ?? [], id), ...(talksTo ? { talksTo } : {}),
        start: change.start ?? 'now', ...(readRetire(change.retire) ? { retire: readRetire(change.retire) } : {}), ...(change.context ? { context: change.context } : {}),
        state: 'planned',
      });
      out.added.push(id);
      out.summary.push(`added ${id} (${role}${model ? `, ${model}` : ''})`);
      continue;
    }

    const member = need(id, change.op);
    const running = roster.has(id);
    if (change.op === 'remove') {
      if (running) throw new Error(`remove: ${id} has an agent on the team. Retire it first (retire_member, which keeps its branch), then remove it.`);
      charter.members = charter.members.filter(m => m !== member);
      for (const other of charter.members) {
        other.checks = other.checks.filter(c => c !== id);
        if (other.talksTo) other.talksTo = other.talksTo.filter(c => c !== id);
      }
      out.removed.push(id);
      out.summary.push(`removed ${id}`);
      if (member.checkout) out.notes.push(`${id}'s branch ${member.checkout.branch} stays in git.`);
      continue;
    }

    const structural = change.model !== undefined || change.provider !== undefined || change.worktree !== undefined || change.repo !== undefined;
    // A retired member can be replaced too: a fresh agent on its branch, with the charter's new settings. A planned one has nothing
    // to replace (change its settings, then launch_member); one marked active that has no agent is started with launch_member.
    if (change.op === 'replace' && !running && member.state !== 'retired') throw new Error(`replace: ${id} has no agent on the team (it is ${member.state}). ${member.state === 'planned' ? 'Use change to set its model, then launch_member.' : 'Start it with launch_member.'}`);
    if (change.op === 'change' && (change.worktree !== undefined || change.repo !== undefined) && member.state !== 'planned') {
      throw new Error(`change ${id}: its worktree and repo are fixed once it has started (${member.state}). For another one, retire it if it is running, remove it, and add it again under a new id.`);
    }
    if (change.op === 'change' && structural && (running || member.state !== 'planned')) {
      throw new Error(`change ${id}: ${running ? 'its agent is running' : `it is ${member.state}`}, and a model, provider, worktree or repo only applies to a new agent. ${member.state === 'active' && !running ? 'Start it with launch_member after the change.' : 'Use replace to run it on a new agent that keeps its worktree and open tasks.'}`);
    }
    if (change.op === 'replace' && (change.worktree !== undefined || change.repo !== undefined)) throw new Error(`replace ${id}: its worktree stays; only model, provider, role and the like can change.`);
    const before = { model: member.model, provider: member.provider, role: member.role };
    if (change.model !== undefined || change.provider !== undefined) {
      const model = change.model !== undefined ? change.model.trim() || undefined : member.model;
      const provider = providerFor(change.provider, member.provider, model, id);
      if (model) member.model = model; else delete member.model;
      if (provider) member.provider = provider; else delete member.provider;
      if (member.model !== before.model || member.provider !== before.provider) delete member.kept;
    }
    if (change.role?.trim()) member.role = change.role.trim();
    if (change.kind) {
      const kind = parseRoleKind(change.kind);
      if (!kind || kind === 'orchestrator') throw new Error(`${id}: kind "${change.kind}" is not one of developer, research, reviewer, communicator, watcher.`);
      member.kind = kind;
    }
    if (change.worktree !== undefined) member.worktree = change.worktree;
    if (change.repo !== undefined) { if (change.repo) member.repo = change.repo; else delete member.repo; }
    if (change.checks) member.checks = existing(change.checks, id);
    if (change.talksTo) { const talks = existing(change.talksTo, id); if (talks.length) member.talksTo = talks; else delete member.talksTo; }
    if (change.start) member.start = change.start;
    if (readRetire(change.retire)) member.retire = readRetire(change.retire);
    if (change.context !== undefined) { if (change.context) member.context = change.context; else delete member.context; }

    const what = [
      member.model !== before.model || member.provider !== before.provider ? `${before.model ?? before.provider ?? 'default'} → ${member.model ?? member.provider ?? 'default'}` : undefined,
      member.role !== before.role ? 'role' : undefined,
    ].filter(Boolean).join(', ');
    if (change.op === 'replace') {
      out.replace.push(id);
      out.summary.push(`replaced ${id}${what ? ` (${what})` : ''}`);
    } else {
      out.changed.push(id);
      out.summary.push(`changed ${id}${what ? ` (${what})` : ''}`);
    }
  }
  return out;
}
