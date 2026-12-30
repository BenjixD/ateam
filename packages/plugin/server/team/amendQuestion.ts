// The question the plugin words for a proposed `amend_team` change: every change in the call, with every setting, so a yes (or a click) on exactly
// this text is a yes to exactly these changes. The orchestrator puts it to the user word for word; nothing is read from how it was phrased.
import { createHash } from 'node:crypto';
import type { Team } from '../model';
import type { Change } from '../teams/amend';

const FIELDS = ['role', 'kind', 'model', 'provider', 'worktree', 'repo', 'checks', 'talksTo', 'start', 'retire', 'context'] as const;

const describe = (change: Change): string => {
  const settings = FIELDS.filter(key => change[key] !== undefined).map(key => `${key} ${JSON.stringify(change[key])}`);
  return `${change.op} ${JSON.stringify(change.id)}${settings.length ? ` (${settings.join(', ')})` : ''}`;
};

/** The ref is a hash of the team and the whole of the changes in order: another member, model, setting or order is another ref. */
export function amendQuestion(team: Team, changes: readonly Change[]): { ref: string; question: string } {
  const canonical = JSON.stringify(changes.map(change => FIELDS.reduce<Record<string, unknown>>((out, key) => (change[key] === undefined ? out : { ...out, [key]: change[key] }), { op: change.op, id: change.id })));
  const ref = createHash('sha256').update(`${team.id}\n${canonical}`).digest('hex').slice(0, 8);
  return { ref, question: `Team question for ${team.name}: ${changes.map(describe).join('; ')}. Do it, yes or no? (ref ${ref})` };
}
