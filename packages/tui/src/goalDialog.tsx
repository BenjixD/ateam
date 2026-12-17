// The dialog a click on a goal row opens: the whole goal, scrollable. It closes on Esc (the host's own dialog key); `goalDetail` holds the text.
import type { Plugin } from '@opencode/plugin/tui';
import { For } from 'solid-js';
import { goalDetail, goalDialogTitle } from './goalDetail';
import type { Goal } from './snapshot';

type Context = Plugin.Context;

export function GoalDialog(props: { context: Context; goal: Goal }) {
  const theme = props.context.theme.text;
  const height = () => Math.max(8, Math.min(40, (props.context.renderer.height || 30) - 17));
  return (
    <box flexDirection="column" paddingLeft={2} paddingRight={2} paddingBottom={1}>
      <text fg={theme.base}><b>{goalDialogTitle(props.goal)}</b></text>
      <scrollbox focused height={height()} paddingTop={1}>
        <For each={goalDetail(props.goal)}>
          {line => (
            <box paddingTop={line.kind === 'heading' ? 1 : 0}>
              <text fg={line.kind === 'muted' ? theme.muted : line.kind === 'heading' ? theme.feedback.info.base : theme.base} wrapMode="word">
                {line.kind === 'heading' ? <b>{line.text}</b> : line.text}
              </text>
            </box>
          )}
        </For>
      </scrollbox>
      <text fg={theme.muted}>↑↓ or the wheel scroll · Esc closes</text>
    </box>
  );
}
