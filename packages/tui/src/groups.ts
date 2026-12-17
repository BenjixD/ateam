// The summary rows of Needs you and Team notes ("3 open decisions"), and the lines they show when a row is expanded. Pure: the view maps
// these lines to boxes, and the click and the palette command only flip a key in the `expanded` set, so every state is testable as text.
import type { Need } from './derive';
import { fit, ROW_WIDTH } from './format';
import { needLine } from './rows';
import type { Snapshot } from './snapshot';

export type GroupTone = 'warn' | 'muted';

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
}

export interface GroupLine {
  kind: 'summary' | 'item';
  /** The group the line belongs to; a click on a summary line toggles it. */
  key: string;
  tone: GroupTone;
  text: string;
  pr?: string;
}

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
  const group = (kind: string, records: typeof decisions, one: string, many: string): Group[] =>
    records.length ? [{ key: `notes:${kind}`, section: 'notes', tone: 'muted', label: plural(records.length, one, many), items: records.map(record => ({ text: `${record.id} ${record.text}` })) }] : [];
  return [...group('decision', decisions, 'decision', 'decisions'), ...group('follow-up', followUps, 'follow-up', 'follow-ups')];
}

/** The lines of a section: a summary line per group, and under an expanded one its full list (wrapped by the view, cut at 4 lines of text). */
export function groupLines(groups: readonly Group[], expanded: ReadonlySet<string>): GroupLine[] {
  return groups.flatMap<GroupLine>(group => {
    const open = expanded.has(group.key);
    const summary: GroupLine = { kind: 'summary', key: group.key, tone: group.tone, text: `${open ? '▼' : '▶'} ${fit(group.label, ROW_WIDTH - 2)}` };
    return open ? [summary, ...group.items.map<GroupLine>(item => ({ kind: 'item', key: group.key, tone: group.tone, text: `  ${fit(item.text, 4 * (ROW_WIDTH - 2))}`, pr: item.pr }))] : [summary];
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
