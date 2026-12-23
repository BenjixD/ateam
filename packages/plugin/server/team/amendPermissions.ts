// `amend_permissions`: the Permissions of a running team (the mode, where outside posts may go, the user's standing consents) changed with the
// user's own yes. Narrowing needs no yes (a stricter mode, a destination taken away, a consent revoked); widening needs the user's yes to a question
// the plugin words from the exact change, read from the conversation (never from the orchestrator's say-so), used up once. Orchestrator only,
// never for an unattended team (nobody is there to say yes to a widening).
import { createHash } from 'node:crypto';
import { defineAgentTool } from '@getpaseo/plugin/server';
import { z } from 'zod';
import { APPROVAL_ALIASES, APPROVAL_MODES, readApproval, readStoredApproval, type ApprovalMode, type Destinations, type Team } from '../model';
import { describeDestinations } from '../model/destinations';
import { truncate } from '../shared';
import { applyConsent, revokeConsents } from './consents';
import { confirmedByUser, replyKind } from './confirm';
import { setApprovalMode } from './approvalMode';
import { failed, Identity, orchestratorCaller } from './identity';
import { readTeamMeta } from './meta';
import { AMEND_PERMISSIONS_TOOL } from './prompt';
import type { TeamStore } from './store';
import type { TeamNotes } from './teamState';

const SERVICES = ['slack', 'jira', 'confluence', 'github'] as const;
const KIND = /^(?:merge|github-write|external:[a-z][\w-]*)$/;
const RANK: Record<ApprovalMode, number> = { manual: 0, supervised: 1, autopilot: 2 };

type Fields = Record<string, string | string[] | boolean>;
export interface PermissionChange {
  mode?: ApprovalMode;
  /** Per service: its places (replacing what it had), or null to take the service's places away. */
  destinations?: Partial<Record<(typeof SERVICES)[number], Fields | null>>;
  grant?: string[];
  revoke?: string[] | 'all';
}

const asList = (value: string | string[] | boolean | undefined): string[] => (Array.isArray(value) ? value : typeof value === 'string' ? value.split(/[\s,]+/) : []).filter(Boolean);

/** Whether `next` for one service lets posts go somewhere `now` did not: a value `now` lacks, a flag turned on, a field `now` had no entry for. */
function fieldsWiden(now: Fields | undefined, next: Fields): boolean {
  return Object.entries(next).some(([key, value]) => {
    const had = now?.[key];
    if (typeof value === 'boolean') return value && had !== true;
    if (Array.isArray(value) || typeof value === 'string') return asList(value).some(item => !asList(had as never).map(x => x.toLowerCase()).includes(item.toLowerCase())) ;
    return false;
  });
}

const RESTRICTS = ['repo', 'site', 'channels', 'project', 'epic', 'backlog', 'space', 'parent'];

/** Whether taking `next` (null: the service's places away) in place of `now` lifts a restriction the policy reads: a repository, channels, a project or a space. Without it a post or merge reaches more than it did (GitHub has no restriction left: any repository). */
function dropsRestriction(service: string, now: Fields | undefined, next: Fields | null): boolean {
  if (!now) return false;
  if (next === null && service !== 'github') return false;
  return RESTRICTS.some(key => asList(now[key] as never).length > 0 && asList(next?.[key] as never).length === 0);
}

/** The parts of the change that widen what the team may do without asking the user, in words (empty: it only narrows). */
export function wideningOf(team: Team, change: PermissionChange): string[] {
  const parts: string[] = [];
  const from = readStoredApproval(team.charter?.approval ?? 'supervised') ?? 'supervised';
  const held = new Set((team.consents ?? []).map(c => c.kind));
  if (change.mode && RANK[change.mode] > RANK[from]) parts.push(`the mode goes from ${from} to ${change.mode}`);
  if (change.mode && from === 'manual' && RANK[change.mode] > RANK[from] && held.size) parts.push(`your standing consent to ${[...held].join(', ')} applies again (manual ignores it)`);
  for (const [service, fields] of Object.entries(change.destinations ?? {})) {
    if (dropsRestriction(service, team.charter?.destinations?.[service as keyof Destinations] as Fields | undefined, fields ?? null)) parts.push(`outside posts and merges on ${service} are no longer limited to ${describeDestinations({ [service]: team.charter?.destinations?.[service as keyof Destinations] } as Destinations).join('; ')}`);
    if (fields && fieldsWiden(team.charter?.destinations?.[service as keyof Destinations] as Fields | undefined, fields)) parts.push(`outside posts may go to ${service}: ${describeDestinations({ [service]: fields } as Destinations).join('; ') || 'as set'}`);
  }
  for (const kind of change.grant ?? []) if (!held.has(kind)) parts.push(`the team may ${kind === 'merge' ? 'merge pull requests' : kind === 'github-write' ? 'comment, review and write on GitHub' : `post to ${kind.replace(/^external:/, '')}`} without asking again`);
  return parts;
}

/** What the change does, in words (both directions). */
function describeChange(team: Team, change: PermissionChange): string {
  const parts = wideningOf(team, change);
  if (change.mode && !parts.some(p => p.startsWith('the mode'))) parts.push(`the mode goes to ${change.mode}`);
  for (const service of Object.keys(change.destinations ?? {})) if (change.destinations![service as keyof typeof change.destinations] === null) parts.push(`the places for ${service} are taken away`);
  for (const [service, fields] of Object.entries(change.destinations ?? {})) if (fields && dropsRestriction(service, team.charter?.destinations?.[service as keyof Destinations] as Fields | undefined, fields)) parts.push(`${service} will then be: ${describeDestinations({ [service]: fields } as Destinations).join('; ') || 'with no place named'}`);
  if (change.revoke) parts.push(`${change.revoke === 'all' ? 'every standing consent is' : `the consent to ${change.revoke.join(', ')} is`} taken back`);
  return parts.join('; ');
}

const canonical = (change: PermissionChange): string => JSON.stringify({ mode: change.mode, destinations: change.destinations && Object.fromEntries(Object.entries(change.destinations).sort(([a], [b]) => a.localeCompare(b))), grant: change.grant && [...change.grant].sort(), revoke: change.revoke === 'all' ? 'all' : change.revoke && [...change.revoke].sort() });

/** The question put to the user: the plugin words it from the change, so a yes to it is a yes to exactly that. */
export function permissionsQuestion(team: Team, change: PermissionChange): { ref: string; question: string } {
  const ref = createHash('sha256').update(`${team.id}\n${canonical(change)}`).digest('hex').slice(0, 8);
  const widening = wideningOf(team, change);
  const reach = (change.grant?.length ?? 0) > 0 || widening.some(w => w.includes('mode goes from')) ? ' Your yes stands for every later action of that kind until you take it back.' : '';
  return { ref, question: `Permissions question for ${team.name}: ${describeChange(team, change)}.${reach} Allow it, yes or no? (ref ${ref})` };
}

const modeSpelling = z.enum(['automatic', ...APPROVAL_MODES, ...(Object.keys(APPROVAL_ALIASES) as Array<keyof typeof APPROVAL_ALIASES>)]);

export interface AmendPermissionsDeps {
  store: TeamStore;
  notes: Pick<TeamNotes, 'apply'>;
  log?: (message: string) => void;
}

export function amendPermissionsTool(deps: AmendPermissionsDeps, identity: Identity = new Identity({ store: deps.store })) {
  const { store } = deps;
  return defineAgentTool({
    name: AMEND_PERMISSIONS_TOOL,
    title: 'Amend the team\'s permissions',
    description: 'Orchestrator only. Change the running team\'s Permissions: `mode` (automatic, supervised, manual), `destinations` (per service, where outside posts and GitHub writes may go; null takes a service\'s places away), `grant` (the user lets the team do this kind of thing without asking again: merge, github-write, external:<service>), `revoke` (take consents back: kinds, or "all"). Making things stricter needs no yes and is done at once. Anything that widens (toward automatic, a new destination, a grant) needs the user\'s own yes: call without `ref` and put the returned question to the user word for word as a message of its own, end your turn, then call again with the same change and the `ref`; the plugin reads their yes from the conversation and refuses without it.',
    input: z.object({
      mode: modeSpelling.optional().describe('automatic, supervised or manual'),
      destinations: z.partialRecord(z.enum(SERVICES), z.union([z.record(z.string(), z.union([z.string(), z.array(z.string()), z.boolean()])), z.null()])).optional().describe('Per service: its places, or null to remove them'),
      grant: z.array(z.string().regex(KIND)).optional().describe('merge, github-write, external:<service>'),
      revoke: z.union([z.literal('all'), z.array(z.string().regex(KIND))]).optional(),
      ref: z.string().optional().describe('The ref of the question the user said yes to'),
    }),
    execute: async (input, context) => {
      const caller = await orchestratorCaller(identity, AMEND_PERMISSIONS_TOOL, context);
      if (failed(caller)) return caller;
      const { team } = caller;
      const id = team.id;
      try {
        if (team.endedAt) throw new Error(`Team ${team.name} has ended.`);
        if (!team.charter) throw new Error(`Team ${team.name} has no approved charter yet: call approve_team first.`);
        const mode = input.mode ? (input.mode === 'automatic' ? 'autopilot' : readApproval(input.mode)) : undefined;
        if (input.mode && !mode) throw new Error(`The mode is automatic, supervised or manual (not "${input.mode}").`);
        const change: PermissionChange = { ...(mode ? { mode } : {}), ...(input.destinations && Object.keys(input.destinations).length ? { destinations: input.destinations as PermissionChange['destinations'] } : {}), ...(input.grant?.length ? { grant: [...new Set(input.grant)] } : {}), ...(input.revoke && (input.revoke === 'all' || input.revoke.length) ? { revoke: input.revoke === 'all' ? 'all' : [...new Set(input.revoke)] } : {}) };
        if (Object.keys(change).length === 0) throw new Error('Nothing to change: give a mode, destinations, grant or revoke.');
        const overlap = change.grant && change.revoke ? (change.revoke === 'all' ? change.grant : change.grant.filter(k => (change.revoke as string[]).includes(k))) : [];
        if (overlap.length) throw new Error(`${overlap.join(', ')} is both granted and revoked in one call.`);
        const widening = wideningOf(team, change);
        const unattended = team.orchestrator === undefined && readTeamMeta(context.agent.metadata)?.unattended;
        let anchor: string | undefined;
        if (widening.length) {
          if (unattended) throw new Error('Not changed: this team has no user to say yes, so its permissions are not widened. They can only be made stricter.');
          const { ref, question } = permissionsQuestion(team, change);
          if (!input.ref) return { text: JSON.stringify({ asked: { ref, question, say: 'Put this question to the user word for word, as a message of its own with nothing before or after it, then end your turn. When they answer yes, call this tool again with the same change and this ref.' } }) };
          if (input.ref !== ref) throw new Error(`That ref is not for this change. Call without a ref to get the question for exactly this change. Nothing was changed.`);
          const { orchestrator } = team;
          const boundary = orchestrator ? { seq: orchestrator.boundarySeq, anchorMessageId: orchestrator.requestAnchor?.messageId } : undefined;
          const confirmation = await confirmedByUser(context.paseo, context.agent.id, [ref], boundary, undefined, team.permissionConfirmedBy, {
            tool: AMEND_PERMISSIONS_TOOL,
            question,
            yes: text => replyKind(text) === 'yes',
            reads: replyKind,
            ask: `Put the question from ${AMEND_PERMISSIONS_TOOL} (no ref) to the user word for word, the ref included, as a message of its own with nothing added before or after it; then end your turn.`,
          });
          if (!confirmation.ok) throw new Error(`${confirmation.reason} Nothing was changed.`);
          anchor = confirmation.anchor;
        }
        // The yes is used up here, once: two calls on one yes change once.
        let spent = false;
        if (anchor) {
          store.update(id, current => {
            if (current.permissionConfirmedBy === anchor) { spent = true; return; }
            current.permissionConfirmedBy = anchor;
          });
          if (spent) throw new Error('That yes was already used. Ask the user again. Nothing was changed.');
        }
        const said = describeChange(team, change);
        const lines: string[] = [];
        if (mode) lines.push(setApprovalMode(store, deps.notes, id, mode, { confirmAutopilot: anchor !== undefined, ...(deps.log ? { log: deps.log } : {}) }).changed ? `mode is ${mode}` : `mode was already ${mode}`);
        store.update(id, current => {
          if (!current.charter) return;
          if (change.destinations) {
            const next: Destinations = { ...(current.charter.destinations ?? {}) };
            for (const [service, fields] of Object.entries(change.destinations)) {
              if (fields === null || Object.keys(fields).length === 0) delete next[service as keyof Destinations];
              else next[service as keyof Destinations] = fields;
            }
            current.charter.destinations = Object.keys(next).length ? next : undefined;
            lines.push('destinations updated');
          }
          for (const kind of change.grant ?? []) if (applyConsent(current, kind, anchor ?? 'the user', 'words')) lines.push(`consent to ${kind} recorded`);
          if (change.revoke) { const gone = revokeConsents(current, change.revoke); lines.push(gone.length ? `consent to ${gone.join(', ')} taken back` : 'no consent to take back'); }
          // The older `external: auto` flag ends with the first change made here: the Permissions it stood for are the ones set now.
          if (current.charter.external === 'auto') { current.charter.external = 'ask'; lines.push('the older `external: auto` setting is cleared'); }
          current.charter.changes = [...(current.charter.changes ?? []), `permissions: ${said}${anchor ? ` with the user's yes (message ${anchor})` : ' (stricter, no yes needed)'}`];
        });
        try {
          deps.notes.apply(id, { decisions: { add: [`Permissions changed${anchor ? ' with the user\'s yes' : ''}: ${truncate(said, 200)}.`] } });
        } catch (error) {
          deps.log?.(`permissions of ${team.name} changed; the team note was not written: ${(error as Error).message}`);
        }
        return { text: `Permissions changed: ${lines.join('; ')}. Tell the user in one line.` };
      } catch (error) {
        return { isError: true, text: (error as Error).message };
      }
    },
  });
}
