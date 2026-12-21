// The summary rows of Needs you and Team notes ("3 open decisions"), and the lines they show when a row is expanded. Pure: the view maps
// these lines to boxes, and the click and the palette command only flip a key in the `expanded` set, so every state is testable as text.
import type { Need } from './derive';
import { fit, ROW_WIDTH } from './format';
import { needLine } from './rows';
import type { Goal, Snapshot } from './snapshot';

export type GroupTone = 'warn' | 'muted' | 'base';

export interface GroupItem {
  text: string;
  /** Opened in the browser when the item is clicked. */
  pr?: string;
}

export interface Group {
  /** Stable across polls: the expanded state is kept under it. */
  key: string;
  section: 'needs' | 'notes';
  tone: GroupTone;
  label: string;
  items: GroupItem[];
  /** Open, only the latest this many items show, above a "+N older" row that opens the rest (its own key, `<key>:older`). Absent: all. */
  latest?: number;
}

export interface GroupLine {
  kind: 'summary' | 'item';
  /** The group the line belongs to; a click on a summary line toggles it. */
  key: string;
  tone: GroupTone;
  text: string;
  pr?: string;
}

/** How many of the team's notes an open row shows before "+N older": the log grows with every turn and is read on request. */
export const NOTES_SHOWN = 10;

const plural = (count: number, one: string, many: string): string => `${count} ${count === 1 ? one : many}`;

const NEEDS: Array<[Need['kind'], (count: number) => string]> = [
  ['permission', n => plural(n, 'permission request', 'permission requests')],
  ['question', n => plural(n, 'open question', 'open questions')],
  ['decision', n => plural(n, 'open decision', 'open decisions')],
  ['follow-up', n => plural(n, 'open follow-up', 'open follow-ups')],
  ['merge', n => `${n} ready to merge`],
];

/** What waits on the user, one group per kind; a kind with nothing in it has no group. */
export function needsGroups(needs: readonly Need[]): Group[] {
  return NEEDS.flatMap(([kind, label]) => {
    const items = needs.filter(need => need.kind === kind);
    return items.length ? [{ key: `needs:${kind}`, section: 'needs' as const, tone: 'warn' as const, label: label(items.length), items: items.map(need => ({ text: needLine(need), pr: need.pr })) }] : [];
  });
}

/** The team's own records: never an alert. */
export function notesGroups(snapshot: Snapshot): Group[] {
  const { decisions, followUps } = snapshot.records;
  const group = (kind: string, records: typeof decisions, one: string, many: string, latest?: number): Group[] =>
    records.length ? [{ key: `notes:${kind}`, section: 'notes', tone: 'muted', label: plural(records.length, one, many), items: records.map(record => ({ text: `${record.id} ${record.text}` })), ...(latest ? { latest } : {}) }] : [];
  return [...group('decision', decisions, 'decision', 'decisions', NOTES_SHOWN), ...group('follow-up', followUps, 'follow-up', 'follow-ups')];
}

const SPEC = { approved: '✓', proposed: '?' } as const;

/** "G6 the title v6 ✓": the id and the version are never cut, the title gives way. */
export function goalLabel(goal: Goal): string {
  const suffix = goal.spec ? ` v${goal.spec.version}${goal.spec.state ? ` ${SPEC[goal.spec.state]}` : ''}` : '';
  const title = goal.title.replace(new RegExp(`^(${goal.id}:\\s*)+`), '').replace(/^(an?|the)\s+/i, '');
  return `${goal.id} ${fit(title, Math.max(0, ROW_WIDTH - 2 - goal.id.length - 1 - suffix.length))}${suffix}`.replace(/ +(v\d)/, ' $1');
}

/** The active goals, one row each: a click opens the whole goal in a dialog (`goalDetail`), so a row has no list under it. Done goals are not listed. */
export function goalRows(snapshot: Snapshot): GroupLine[] {
  return snapshot.goals.filter(goal => goal.status === 'active').map<GroupLine>(goal => ({ kind: 'summary', key: `goals:${goal.id}`, tone: 'base', text: `› ${goalLabel(goal)}` }));
}

/** The lines of a section: a summary line per group, and under an expanded one its full list (wrapped by the view, cut at 4 lines of text). */
export function groupLines(groups: readonly Group[], expanded: ReadonlySet<string>): GroupLine[] {
  return groups.flatMap<GroupLine>(group => {
    const open = expanded.has(group.key);
    const summary: GroupLine = { kind: 'summary', key: group.key, tone: group.tone, text: `${open ? '▼' : '▶'} ${fit(group.label, ROW_WIDTH - 2)}` };
    if (!open) return [summary];
    const item = (entry: GroupItem): GroupLine => ({ kind: 'item', key: group.key, tone: group.tone, text: `  ${fit(entry.text, 4 * (ROW_WIDTH - 2))}`, pr: entry.pr });
    const older = group.latest !== undefined ? group.items.length - group.latest : 0;
    if (older <= 0) return [summary, ...group.items.map(item)];
    const olderKey = `${group.key}:older`;
    const more = expanded.has(olderKey);
    const row: GroupLine = { kind: 'summary', key: olderKey, tone: group.tone, text: `  ${more ? '▼' : '▶'} +${older} older` };
    return [summary, row, ...(more ? group.items : group.items.slice(older)).map(item)];
  });
}

export function toggled(expanded: ReadonlySet<string>, key: string): Set<string> {
  const next = new Set(expanded);
  if (!next.delete(key)) next.add(key);
  return next;
}

/** All of the groups open, or, when any is open, all closed: the keyboard's way to the same toggle. */
export function toggledAll(expanded: ReadonlySet<string>, groups: readonly Group[]): Set<string> {
  const open = groups.some(group => expanded.has(group.key));
  return new Set(open ? [] : groups.map(group => group.key));
}
