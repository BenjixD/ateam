// The sidebar's sections, over the shared store. Renders only read signals and `core.view()`: no file, `gh` or timer work here.
import type { Plugin } from '@opencode/plugin/tui';
import { createEffect, createMemo, For, onCleanup, Show, type JSX } from 'solid-js';
import type { Core } from './core';
import { isStale, memberRows, memberSummary, needsYou, prViews, runHealth, spendView, type MemberRow, type PrView } from './derive';
import { ago, ROW_WIDTH } from './format';
import type { Actions } from './actions';

export interface Sections {
  needs: boolean;
  members: boolean;
  prs: boolean;
  spend: boolean;
  footer: boolean;
}

interface Props {
  context: Context;
  core: Core;
  /** Bumps whenever the store changes: reading it makes a memo follow the store. */
  version: () => number;
  actions: Actions;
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

export function memberRight(row: MemberRow): string {
  const parts: string[] = [row.member.state === 'unknown' ? row.member.rawState : row.member.state];
  if (row.member.task) parts.push(row.member.task.id);
  if (row.ageMs !== undefined) parts.push(ago(row.ageMs));
  return parts.join(' ');
}

const CHECK_GLYPH = { pass: '✓', fail: '✗', pending: '…', none: '–', unknown: '?' } as const;

export function prRight(view: PrView): string {
  if (view.ready) return 'ready ✓';
  const parts: string[] = [];
  if (view.draft) parts.push('draft');
  parts.push(`ci${CHECK_GLYPH[view.checks]}`);
  if (view.review === 'changes') parts.push('rev✗');
  else if (view.reviews && view.review !== 'approved') parts.push(`rev ${view.reviews.approved}/${view.reviews.required}`);
  else parts.push(view.review === 'approved' ? 'rev✓' : 'rev–');
  if (view.conflict) parts.push('conflict');
  return parts.join(' ');
}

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

function Section(props: { context: Context; title: string; count: number; open: boolean; force?: boolean; summary: string; aside?: string; toggle: () => void; children: JSX.Element }) {
  const collapsible = () => props.count > 2 && !props.force;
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
  const rows = createMemo(() => (ok() ? memberRows(ok()!.snapshot, ok()!.team.now) : []));
  const prs = createMemo(() => (ok() ? prViews(ok()!.snapshot, ok()!.team.prs) : { open: [], done: 0 }));
  const needs = createMemo(() => (ok() ? needsYou(ok()!.snapshot, prs().open) : []));
  const spend = createMemo(() => (ok() ? spendView(ok()!.snapshot) : undefined));
  const stuck = createMemo(() => rows().some(row => row.stuck));
  const note = createMemo(() => {
    const current = team();
    if (!current) return undefined;
    if (!current.snapshot.ok) {
      return current.snapshot.reason === 'missing' ? 'no snapshot yet' : `unsupported team data (${current.snapshot.detail ?? current.snapshot.reason})`;
    }
    return isStale(current.snapshot.snapshot, current.now) ? `as of ${ago(current.now - current.snapshot.snapshot.generatedAt)} ago` : undefined;
  });
  const prAside = createMemo(() => {
    const current = ok();
    if (!current) return undefined;
    if (current.team.polling) return 'polling…';
    if (current.team.prsError) return 'gh failed';
    return current.team.prsFetchedAt ? `${ago(current.team.now - current.team.prsFetchedAt)} ago` : prs().open.length ? 'not polled' : undefined;
  });

  return (
    <Show when={team()}>
      <box flexDirection="column" gap={1}>
        <Show when={note()}>
          <text fg={tone(context, 'muted')} wrapMode="none" truncate>{note()}</text>
        </Show>
        <Show when={props.sections.needs && needs().length > 0}>
          <Section context={context} title="Needs you" count={needs().length} open force summary="" toggle={() => {}}>
            <For each={needs().slice(0, 4)}>
              {item => (
                <box flexDirection="row" gap={1} minWidth={0} onMouseUp={() => item.pr && props.actions.openPr(item.pr)}>
                  <text flexShrink={0} fg={tone(context, 'warn')}>!</text>
                  <text fg={tone(context, 'warn')} flexGrow={1} flexShrink={1} minWidth={0}>{item.member ? `${item.member}: ${item.text}` : item.text}</text>
                </box>
              )}
            </For>
            <Show when={needs().length > 4}>
              <text fg={tone(context, 'muted')}>+{needs().length - 4} more</text>
            </Show>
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
                    onClick={() => props.actions.focusPane(row.member.label, row.member.paneId)}
                  />
                );
              }}
            </For>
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
                    <text fg={tone(context, 'muted')} wrapMode="none" truncate>{`  ${entry.title}`}</text>
                  </Show>
                </box>
              )}
            </For>
            <Show when={prs().done > 0}>
              <text fg={tone(context, 'muted')}>{`${prs().done} merged or closed`}</text>
            </Show>
          </Section>
        </Show>
        <Show when={props.sections.spend && spend()}>
          <Section context={context} title="Spend" count={1} open summary="" toggle={() => {}}>
            <text fg={tone(context, spend()!.level === 'over' ? 'bad' : spend()!.level === 'warn' ? 'warn' : 'base')} wrapMode="none" truncate>{spend()!.text}</text>
            <Show when={spend()!.bar}>
              <text fg={tone(context, spend()!.level === 'over' ? 'bad' : spend()!.level === 'warn' ? 'warn' : 'muted')} wrapMode="none" truncate>{spend()!.bar}</text>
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
    <Show when={line()}>
      <text fg={tone(props.context, 'muted')} wrapMode="none" truncate>{line()}</text>
    </Show>
  );
}

export { ROW_WIDTH };
