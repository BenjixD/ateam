// The team id of an adopted session: a stable UUID, so adopting the same session again finds the same team.
import { createHash } from 'node:crypto';

/** Frozen: changing it changes every adopted team's id. */
export const TEAM_NAMESPACE = 'b7c1e3a2-5d4f-4a86-9c0e-3f6a1d2b8e47';

const bytesOf = (uuid: string) => Buffer.from(uuid.replace(/-/g, ''), 'hex');

/** RFC 4122 UUIDv5 (SHA-1) of `name` in `namespace`. */
export function uuidv5(name: string, namespace: string = TEAM_NAMESPACE): string {
  const hash = createHash('sha1').update(bytesOf(namespace)).update(name, 'utf8').digest().subarray(0, 16);
  hash[6] = (hash[6] & 0x0f) | 0x50;
  hash[8] = (hash[8] & 0x3f) | 0x80;
  const hex = hash.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** The team id for an opencode session id (`ses_...`). */
export const teamIdForSession = (sessionId: string): string => uuidv5(sessionId);

export const SESSION_ID = /^ses_[A-Za-z0-9]+$/;
