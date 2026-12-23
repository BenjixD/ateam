// What the user consented to for the whole team, once: a standing yes for every later action of a kind (a merge, a GitHub write, a post to an
// outside service), so that `supervised` does not ask again. A consent is recorded only from the user: their yes to the question about a request
// of that kind (`team_permission`, or their answer in the host), or their own words (`amend_permissions`). Never from a member, and never by the
// orchestrator alone. `manual` ignores them; the user's `amend_permissions` can take them back.
import type { Consent, Team } from '../model';
import { grantedServices } from '../model/destinations';
import type { RequestClass } from './policy';

export const MERGE_CONSENT = 'merge';
export const GITHUB_CONSENT = 'github-write';
export const externalConsent = (service: string): string => `external:${service}`;

/** The consent kind a request of this class falls under, or undefined for a class a consent never covers (reads, plans, questions, review posts, ordinary actions). */
export function consentKindOf(cls: RequestClass): string | undefined {
  if (cls.kind === 'gh-write') return cls.merge ? MERGE_CONSENT : GITHUB_CONSENT;
  if (cls.kind === 'external' && !cls.read && !cls.looksRead) return externalConsent(cls.service);
  return undefined;
}

/** The kinds the team holds a consent for. */
export const consentKindsOf = (team: Pick<Team, 'consents'> | undefined): string[] => (team?.consents ?? []).map(c => c.kind);

/** Records a consent (once per kind), inside an update of the team record. */
export function applyConsent(team: Team, kind: string, anchor: string, via: Consent['via']): boolean {
  if ((team.consents ?? []).some(c => c.kind === kind)) return false;
  team.consents = [...(team.consents ?? []), { kind, grantedAt: new Date().toISOString(), anchor, via }];
  return true;
}

/** Takes consents back (the user said so); returns the kinds that were held. */
export function revokeConsents(team: Team, kinds: readonly string[] | 'all'): string[] {
  const held = team.consents ?? [];
  const gone = held.filter(c => kinds === 'all' || kinds.includes(c.kind)).map(c => c.kind);
  if (gone.length) team.consents = held.filter(c => !gone.includes(c.kind));
  return gone;
}

/** The consent a user's yes to this request records for this team: its kind, but for a post to a service only where the user approved a destination (elsewhere it only drafts). */
export function consentToRecord(team: Pick<Team, 'charter'>, cls: RequestClass): string | undefined {
  if (cls.kind === 'external' && !cls.services.some(service => grantedServices(team.charter?.destinations).includes(service))) return undefined;
  return consentKindOf(cls);
}
