// What the user typed. A user-role message of the orchestrator's conversation is not always theirs: the harness and the plugin put blocks
// there (a background result, a system update, a Paseo message, a notice from a member). Only the text they typed can be a yes, so the
// timeline a confirmation reads is cleaned first: a message that is only such blocks is dropped, a block inside one is cut out.
import type { PaseoApi } from '@getpaseo/client';

const INJECTED_BLOCK = /<(background-result|system-update|paseo-message|system-reminder|tool-result)\b[\s\S]*?(?:<\/\1>|\/>|$)/gi;
const SENT_BY_PLUGIN = /\(Sent by the plugin, not typed by the user\.[\s\S]*$/i;
const PLUGIN_START = /^\[(?:task|team|permission|agent-teams)\b/i;

/** What the user typed in a message that arrived as theirs, or undefined when none of it is theirs. */
export function typedText(raw: string): string | undefined {
  if (PLUGIN_START.test(raw.trimStart())) return undefined;
  const typed = raw.replace(INJECTED_BLOCK, ' ').replace(SENT_BY_PLUGIN, '').trim();
  return typed === '' || PLUGIN_START.test(typed) ? undefined : typed;
}

interface Item { type?: string; text?: string }
interface Entry { item: Item }

/** `target` as it is, except that reading `key` gives `value`; every other member is the target's own (methods keep their `this`). */
function except<T extends object>(target: T, key: string, value: unknown): T {
  return new Proxy(target, {
    get(t, k) {
      if (k === key) return value;
      const found = Reflect.get(t, k, t);
      return typeof found === 'function' ? found.bind(t) : found;
    },
  });
}

/** The same Paseo API, but every timeline it reads holds only what the user typed in their messages (the orchestrator's own are unchanged). */
export function typedOnly(paseo: PaseoApi): PaseoApi {
  const clean = async (page: { entries: unknown[] }) => ({
    ...page,
    entries: (page.entries as Entry[]).flatMap(entry => {
      if (entry.item.type !== 'user_message' || typeof entry.item.text !== 'string') return [entry];
      const typed = typedText(entry.item.text);
      return typed === undefined ? [] : [{ ...entry, item: { ...entry.item, text: typed } }];
    }),
  });
  const ref = (agentId: string) => {
    const agent = paseo.agents.ref(agentId);
    const timeline = except(agent.timeline, 'refetch', async (...args: unknown[]) => clean(await (agent.timeline.refetch as (...a: unknown[]) => Promise<{ entries: unknown[] }>)(...args)));
    return except(agent, 'timeline', timeline);
  };
  return except(paseo, 'agents', except(paseo.agents, 'ref', ref));
}
