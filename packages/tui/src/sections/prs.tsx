// The PRs section of the sidebar: only the team's tracked PRs (snapshot.trackedPRs), their checks, reviews and mergeable state, ready ones
// highlighted. A render only reads the store's state through `section`; nothing here fetches.
import type { Plugin } from '@opencode/plugin/tui';
import { For, Show } from 'solid-js';
import type { PrRow, PrSection, Tone } from '../prs/view';

type Context = Plugin.Context;

function color(context: Context, tone: Tone) {
  const text = context.theme.text;
  switch (tone) {
    case 'ready': return text.feedback.success.base;
    case 'bad': return text.feedback.error.base;
    case 'warn': return text.feedback.warning.base;
    case 'muted': return text.muted;
    default: return text.base;
  }
}

export interface PrsSectionProps {
  context: Context;
  section: () => PrSection;
  /** A row click opens the PR. */
  onOpen: (row: PrRow) => void;
}

export function PrsSection(props: PrsSectionProps) {
  const context = props.context;
  return (
    <Show when={props.section().rows.length > 0 || props.section().hidden > 0}>
      <box flexDirection="column">
        <text fg={color(context, 'plain')} wrapMode="none" truncate><b>{props.section().title}</b></text>
        <For each={props.section().rows}>
          {row => (
            <box flexDirection="row" gap={1} minWidth={0} onMouseUp={() => props.onOpen(row)}>
              <text flexShrink={0} fg={color(context, row.tone)}>{row.ready ? '✓' : '⎇'}</text>
              <text fg={color(context, row.tone)} wrapMode="none" truncate flexGrow={1} flexShrink={1} minWidth={0}>
                {row.ready ? <b>{row.text}</b> : row.text}
              </text>
            </box>
          )}
        </For>
        <Show when={props.section().hidden > 0}>
          <text fg={color(context, 'muted')}>{`${props.section().hidden} merged or closed`}</text>
        </Show>
        <Show when={props.section().note}>
          <text fg={color(context, 'muted')} wrapMode="none" truncate>{props.section().note}</text>
        </Show>
      </box>
    </Show>
  );
}
