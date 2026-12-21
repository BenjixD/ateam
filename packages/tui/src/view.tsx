// The sidebar's sections, over the shared store. Renders only read signals and `core.view()`: no file, `gh` or timer work here.
import type { Plugin } from '@opencode/plugin/tui';
import { createEffect, createMemo, For, onCleanup, Show, untrack, type JSX } from 'solid-js';
import type { Core } from './core';
import { isStale, memberRows, memberSummary, needsYou, prViews, runHealth, spendView, type PrView } from './derive';
import { goalRows, groupLines, needsGroups, notesGroups, type GroupLine } from './groups';
import { footerLines, memberRight, prRight } from './rows';
import { ago, fit, ROW_WIDTH } from './format';
import type { Actions } from './actions';
import { paseoRow, type PaseoMonitor } from './paseo';
import { approvalRow } from './approval';

export interface Sections {
  needs: boolean;
  members: boolean;
  prs: boolean;
  spend: boolean;
  notes: boolean;
  goals: boolean;
  footer: boolean;
}

interface Props {
  context: Context;
  core: Core;
  /** Bumps whenever the store changes: reading it makes a memo follow the store. */
  version: () => number;
  /** The summary rows that are open: kept for the session by the plugin, not persisted. */
  expanded: () => ReadonlySet<string>;
  toggleGroup: (key: string) => void;
  /** A click on a goal row: opens the goal's dialog. */
  openGoal: (sessionID: string, id: string) => void;
  actions: Actions;
  /** The Paseo dot: what it reads, and the reconnect a click on it starts (the plugin asks the user first). */
  paseo: PaseoMonitor;
  reconnect: (sessionID: string) => void;
  /** A click on the permission row: the modal of approval modes (the plugin shows it and makes the change). */
  pickApproval: (sessionID: string) => void;
  /** A click on the session id in the footer: copies it. */
  copyId: (sessionID: string) => void;
  sections: Sections;
  sessionID: string;
}

type Context = Plugin.Context;
type Tone = 'base' | 'muted' | 'ok' | 'warn' | 'bad' | 'info';

type Color = Context['theme']['text']['base'];
const tone = (context: Context, name: Tone): Color => {
  const text = context.theme.text;
  switch (name) {
    case 'muted': return text.muted;
    case 'ok': return text.feedback.success.base;
    case 'warn': return text.feedback.warning.base;
    case 'bad': return text.feedback.error.base;
    case 'info': return text.feedback.info.base;
    default: return text.base;
  }
};

const STATE_GLYPH: Record<string, [string, Tone]> = {
  running: ['●', 'ok'], idle: ['○', 'muted'], blocked: ['◆', 'warn'], error: ['✗', 'bad'], closed: ['·', 'muted'], unknown: ['?', 'muted'],
};

function prTone(view: PrView): Tone {
  if (view.ready) return 'ok';
  if (view.checks === 'fail' || view.review === 'changes' || view.conflict) return 'bad';
  if (view.checks === 'pending' || !view.polled) return 'muted';
  return 'base';
}

function Row(props: { context: Context; glyph: string; glyphTone: Tone; label: string; right: string; rightTone: Tone; bold?: boolean; onClick?: () => void }) {
  return (
    <box flexDirection="row" gap={1} minWidth={0} onMouseUp={() => props.onClick?.()}>
      <text flexShrink={0} fg={tone(props.context, props.glyphTone)}>{props.glyph}</text>
      <text fg={tone(props.context, props.bold ? props.rightTone : 'base')} wrapMode="none" truncate flexGrow={1} flexShrink={1} minWidth={0}>
        {props.bold ? <b>{props.label}</b> : props.label}
      </text>
      <text fg={tone(props.context, props.rightTone)} wrapMode="none" flexShrink={0}>{props.right}</text>
    </box>
  );
}

/** The summary and item lines of a group section: a click on a summary line opens or closes its list. */
function Lines(props: { context: Context; lines: GroupLine[]; actions: Actions; toggleGroup: (key: string) => void }) {
  return (
    <For each={props.lines}>
      {line => (
        <Show
          when={line.kind === 'item'}
          fallback={
            <text fg={tone(props.context, line.tone)} wrapMode="none" truncate onMouseUp={() => props.toggleGroup(line.key)}>
              {line.text}
            </text>
          }
        >
          <box paddingLeft={2}>
            <text fg={tone(props.context, line.tone)} wrapMode="word" onMouseUp={() => line.pr && props.actions.openPr(line.pr)}>
              {line.text.slice(2)}
            </text>
          </box>
        </Show>
      )}
    </For>
  );
}

function Section(props: { context: Context; title: string; count: number; open: boolean; force?: boolean; always?: boolean; summary: string; aside?: string; toggle: () => void; children: JSX.Element }) {
  const collapsible = () => (props.always || props.count > 2) && !props.force;
  const shown = () => !collapsible() || props.open;
  return (
    <box>
      <box flexDirection="row" gap={1} onMouseDown={() => collapsible() && props.toggle()}>
        <Show when={collapsible()}>
          <text fg={tone(props.context, 'base')}>{props.open ? '▼' : '▶'}</text>
        </Show>
        <text fg={tone(props.context, 'base')} wrapMode="none" truncate>
          <b>{props.title}</b>
          <Show when={!shown()}>
            <span style={{ fg: tone(props.context, 'muted') }}> ({props.summary})</span>
          </Show>
          <Show when={shown() && props.aside}>
            <span style={{ fg: tone(props.context, 'muted') }}> {props.aside}</span>
          </Show>
        </text>
      </box>
      <Show when={shown()}>{props.children}</Show>
    </box>
  );
}

export function useTeam(props: Props) {
  const team = createMemo(() => (props.version(), props.core.view(props.sessionID)));
  const teamId = createMemo(() => team()?.team.id);
  createEffect(() => {
    if (!teamId()) return;
    onCleanup(props.core.attach(props.sessionID));
  });
  return team;
}

export function SidebarContent(props: Props) {
  const context = props.context;
  const [view, updateView] = context.storage.store('view', { initial: { members: true, prs: true } });
  const team = useTeam(props);
  const toggle = (key: 'members' | 'prs') => () => {
    void updateView(draft => { draft[key] = !draft[key]; }).catch(error => console.error('Failed to persist team sidebar state', error));
  };
  const ok = createMemo(() => {
    const current = team();
    return current && current.snapshot.ok ? { team: current, snapshot: current.snapshot.snapshot } : undefined;
  });
  const linked = createMemo(() => team()?.team.id);
  createEffect(() => {
    if (!linked()) return;
    onCleanup(props.paseo.watch(props.sessionID, untrack(team)!.team));
  });
  const link = createMemo(() => (props.version(), props.paseo.get(props.sessionID)));
  const linkRow = createMemo(() => paseoRow(link().state, link().busy));
  const permission = createMemo(() => approvalRow(team()?.team.approval));
  const rows = createMemo(() => (ok() ? memberRows(ok()!.snapshot, ok()!.team.now) : []));
  const prs = createMemo(() => (ok() ? prViews(ok()!.snapshot, ok()!.team.prs) : { open: [], done: 0 }));
  const needs = createMemo(() => (ok() ? needsYou(ok()!.snapshot, prs().open) : []));
  const spend = createMemo(() => (ok() ? spendView(ok()!.snapshot, ok()!.team.now) : undefined));
  const needLines = createMemo(() => groupLines(needsGroups(needs()), props.expanded()));
  const goalLines = createMemo(() => (ok() ? goalRows(ok()!.snapshot) : []));
  const noteLines = createMemo(() => (ok() ? groupLines(notesGroups(ok()!.snapshot), props.expanded()) : []));
  const stuck = createMemo(() => rows().some(row => row.stuck));
  const note = createMemo(() => {
    const current = team();
    if (!current) return undefined;
    if (!current.snapshot.ok) {
      if (current.snapshot.reason === 'missing') return 'no snapshot yet';
      return current.snapshot.reason === 'invalid' ? 'unreadable team data' : `unsupported team data (${current.snapshot.detail ?? ''})`.replace(' ()', '');
    }
    return isStale(current.snapshot.snapshot, current.now) ? `as of ${ago(current.now - current.snapshot.snapshot.generatedAt)} ago` : undefined;
  });
  const prAside = createMemo(() => {
    const current = ok();
    if (!current) return undefined;
    if (current.team.polling) return 'polling…';
    if (current.team.prsError) return 'gh failed';
    return current.team.prsFetchedAt ? (current.team.now - current.team.prsFetchedAt < 10_000 ? 'just now' : `${ago(current.team.now - current.team.prsFetchedAt)} ago`) : prs().open.length ? 'not polled' : undefined;
  });

  return (
    <Show when={team()}>
      <box flexDirection="column" gap={1}>
        <Row context={context} glyph={linkRow().glyph} glyphTone={linkRow().tone} label={linkRow().label} right={linkRow().right} rightTone={linkRow().tone} onClick={() => props.reconnect(props.sessionID)} />
        <Row context={context} glyph={permission().glyph} glyphTone={permission().tone} label={permission().label} right={permission().right} rightTone={permission().tone} onClick={() => props.pickApproval(props.sessionID)} />
        <Show when={note()}>
          <text fg={tone(context, 'muted')} wrapMode="none" truncate>{note()}</text>
        </Show>
        <Show when={props.sections.needs && needLines().length > 0}>
          <Section context={context} title="Needs you" count={1} open summary="" toggle={() => {}}>
            <Lines context={context} lines={needLines()} actions={props.actions} toggleGroup={props.toggleGroup} />
          </Section>
        </Show>
        <Show when={props.sections.members && rows().length > 0}>
          <Section context={context} title="Members" count={rows().length} open={view.members} force={stuck()} summary={memberSummary(rows())} toggle={toggle('members')}>
            <For each={rows()}>
              {row => {
                const glyph = () => (row.stuck ? (['⚠', 'warn'] as [string, Tone]) : STATE_GLYPH[row.member.state]);
                return (
                  <Row
                    context={context}
                    glyph={glyph()[0]}
                    glyphTone={glyph()[1]}
                    label={row.member.label}
                    right={memberRight(row)}
                    rightTone={row.stuck ? 'warn' : row.member.state === 'running' ? 'base' : row.member.state === 'blocked' ? 'warn' : 'muted'}
                    bold={row.stuck}
                    onClick={() => props.actions.openPane(props.sessionID, row.member.label, row.member.paneId)}
                  />
                );
              }}
            </For>
          </Section>
        </Show>
        <Show when={props.sections.goals && goalLines().length > 0}>
          <Section context={context} title="Goals" count={1} open summary="" toggle={() => {}}>
            <Lines context={context} lines={goalLines()} actions={props.actions} toggleGroup={key => props.openGoal(props.sessionID, key.slice('goals:'.length))} />
          </Section>
        </Show>
        <Show when={props.sections.prs && (prs().open.length > 0 || prs().done > 0)}>
          <Section
            context={context}
            title="PRs"
            count={prs().open.length}
            open={view.prs}
            summary={`${prs().open.length} open${prs().open.filter(entry => entry.ready).length ? `, ${prs().open.filter(entry => entry.ready).length} ready` : ''}`}
            aside={prAside()}
            toggle={toggle('prs')}
          >
            <For each={prs().open}>
              {entry => (
                <box>
                  <Row
                    context={context}
                    glyph={entry.ready ? '✓' : '⎇'}
                    glyphTone={prTone(entry)}
                    label={`#${entry.pr.number}${entry.pr.member ? ` ${entry.pr.member}` : ''}`}
                    right={prRight(entry)}
                    rightTone={prTone(entry)}
                    bold={entry.ready}
                    onClick={() => props.actions.openPr(entry.pr.url)}
                  />
                  <Show when={entry.title}>
                    <text fg={tone(context, 'muted')} wrapMode="none" truncate>{`  ${fit(entry.title, ROW_WIDTH - 2)}`}</text>
                  </Show>
                </box>
              )}
            </For>
            <Show when={prs().done > 0}>
              <text fg={tone(context, 'muted')}>{`${prs().done} merged or closed`}</text>
            </Show>
          </Section>
        </Show>
        <Show when={props.sections.notes && noteLines().length > 0}>
          <Section context={context} title="Team notes" count={1} open summary="" toggle={() => {}}>
            <Lines context={context} lines={noteLines()} actions={props.actions} toggleGroup={props.toggleGroup} />
          </Section>
        </Show>
        <Show when={props.sections.spend && spend()}>
          <Section context={context} title="Spend" count={1} open summary="" toggle={() => {}}>
            <text fg={tone(context, spend()!.level === 'over' ? 'bad' : spend()!.level === 'warn' ? 'warn' : 'base')} wrapMode="none" truncate>{spend()!.text}</text>
            <Show when={spend()!.bar}>
              <text fg={tone(context, spend()!.level === 'over' ? 'bad' : spend()!.level === 'warn' ? 'warn' : 'muted')} wrapMode="none" truncate>{spend()!.bar}</text>
            </Show>
            <Show when={spend()!.detail}>
              <text fg={tone(context, 'muted')} wrapMode="none" truncate>{spend()!.detail}</text>
            </Show>
          </Section>
        </Show>
      </box>
    </Show>
  );
}

export function SidebarFooter(props: Props) {
  const team = createMemo(() => (props.version(), props.core.view(props.sessionID)));
  const line = createMemo(() => {
    const current = team();
    if (!current) return undefined;
    if (!current.snapshot.ok) return 'team: no data';
    const snapshot = current.snapshot.snapshot;
    return runHealth(snapshot, prViews(snapshot, current.prs).open, current.now);
  });
  return (
    <Show when={team()}>
      <box flexDirection="column">
        <For each={footerLines(line(), props.sessionID)}>
          {text => (
            <text fg={tone(props.context, 'muted')} wrapMode="none" truncate onMouseUp={() => text === props.sessionID && props.copyId(props.sessionID)}>{text}</text>
          )}
        </For>
      </box>
    </Show>
  );
}

export { ROW_WIDTH };
