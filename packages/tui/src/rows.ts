// The right-hand text of a sidebar row: pure, so the 36-column layout is testable without a renderer.
import type { MemberRow, PrView } from './derive';
import { ago } from './format';

/** The member's name leads the line unless the text already names it. */
export const needLine = (item: { member?: string; text: string }): string =>
  item.member && !item.text.includes(item.member) ? `${item.member}: ${item.text}` : item.text;

export function memberRight(row: MemberRow): string {
  const parts: string[] = [row.member.state === 'unknown' ? row.member.rawState : row.member.state];
  if (row.member.task) parts.push(row.member.task.id);
  if (row.ageMs !== undefined) parts.push(ago(row.ageMs));
  return parts.join(' ');
}

const CHECK_GLYPH = { pass: '✓', fail: '✗', pending: '…', none: '–', unknown: '?' } as const;

export function prRight(view: PrView): string {
  if (!view.polled) return 'not polled';
  if (view.ready) return 'ready ✓';
  const parts: string[] = [];
  if (view.draft) parts.push('draft');
  parts.push(`ci${CHECK_GLYPH[view.checks]}`);
  if (view.review === 'changes') parts.push('rev✗');
  else parts.push(view.review === 'approved' ? 'rev✓' : view.review === 'required' ? 'rev…' : 'rev–');
  if (view.conflict) parts.push('conflict');
  return parts.join(' ');
}


/** The footer's lines: the run health as before (when there is one), then this session's id. */
export const footerLines = (health: string | undefined, sessionID: string): string[] => [...(health ? [health] : []), sessionID];
