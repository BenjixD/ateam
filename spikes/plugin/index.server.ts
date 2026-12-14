// agent-teams spike plugin: observes the hooks the real plugin will depend on. See docs/spikes.md.
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { closeWindow, openWindow } from "./server/iterm";
import { clip, log, readConfig } from "./server/log";
import { SPIKE_TOOLS } from "./server/tools";

const SPIKE_PROMPT =
  "You have spike_* tools from the agent-teams spike plugin. Use them only when the user asks for a spike.";

export default function contribute(server: PluginServerContext) {
  /** iTerm window per agent this plugin opened one for. */
  const windows = new Map<string, string>();
  let disposed = false;

  // S3: attach tools and a prompt line to every agent that opens; log what the request offers.
  server.addHook("agent.open.before", async ({ request }) => {
    log("S3", "agent.open.before", {
      agentId: request.agentId,
      provider: request.provider,
      reason: request.reason,
      purpose: request.purpose,
      requestKeys: Object.keys(request),
      existingTools: request.tools.map((tool) => tool.name),
    });
    return {
      ...request,
      tools: [...request.tools, ...SPIKE_TOOLS],
      appendSystemPrompt: [...(request.appendSystemPrompt ?? []), SPIKE_PROMPT],
    };
  });

  // S1 and S6: open an iTerm window on the new agent's opencode session.
  server.addHook("agent.create.after", async ({ agent }, { paseo }) => {
    log("lifecycle", "agent.create.after", { agentId: agent.id, provider: agent.provider, cwd: agent.cwd, title: agent.title });
    const config = readConfig();
    if (!config.openPanes || !agent.provider.startsWith("opencode") || agent.background) return;
    try {
      // The provider session may not exist yet at creation: poll briefly.
      const ref = paseo.agents.ref(agent.id);
      let sessionId: string | null = null;
      for (let attempt = 0; attempt < 20 && !sessionId && !disposed; attempt++) {
        await ref.refresh();
        sessionId = ref.runtimeInfo?.sessionId ?? null;
        if (!sessionId) await new Promise((resolve) => setTimeout(resolve, 500));
      }
      log("S1", "session", { agentId: agent.id, runtimeInfo: ref.runtimeInfo });
      if (!sessionId) return;
      const command = config.paneCommand.replace("{sessionId}", sessionId);
      const windowId = await openWindow(agent.title ?? agent.id, agent.cwd, command);
      windows.set(agent.id, windowId);
      log("S6", "window.opened", { agentId: agent.id, windowId, command });
    } catch (error) {
      log("S6", "window.error", { agentId: agent.id, error: String(error) });
    }
  });

  const close = async (agentId: string, event: string) => {
    log("lifecycle", event, { agentId });
    const windowId = windows.get(agentId);
    if (!windowId) return;
    windows.delete(agentId);
    try {
      await closeWindow(windowId);
      log("S6", "window.closed", { agentId, windowId });
    } catch (error) {
      log("S6", "window.error", { agentId, windowId, error: String(error) });
    }
  };
  server.addHook("agent.close.after", async ({ agent }) => close(agent.id, "agent.close.after"));
  server.addHook("agent.archive.after", async ({ agent }) => close(agent.id, "agent.archive.after"));

  // S2: does a turn typed in the pane show up here, and with which messages?
  server.addHook("agent.turn.before", async ({ agent, turnId }) => {
    log("S2", "agent.turn.before", { agentId: agent.id, turnId });
  });
  server.addHook("agent.turn.after", async ({ agent, turnId, outcome }, { paseo }) => {
    let items: Array<{ type: unknown; text: string }> = [];
    try {
      // As the hook's own docs say: read the latest whole turn, keep the entries of this turn.
      const page = await paseo.agents.ref(agent.id).timeline.refetch({ direction: "tail", limit: 1, wholeTurns: true });
      items = page.entries
        .filter((entry) => turnId !== null && entry.turnId === turnId)
        .map(({ item }) => ({ type: item.type, text: clip("text" in item ? item.text : "", 120) }));
    } catch (error) {
      log("S2", "timeline.error", { agentId: agent.id, error: String(error) });
    }
    log("S2", "agent.turn.after", { agentId: agent.id, turnId, outcome, items });
  });

  // S5: answer permission requests by config, and see whether the answer sticks.
  server.addHook("agent.permission.before", async ({ agent, request }, { paseo }) => {
    const { permissions } = readConfig();
    log("S5", "agent.permission.before", {
      agentId: agent.id,
      provider: agent.provider,
      requestId: request.id,
      name: request.name,
      kind: request.kind,
      title: request.title,
      policy: permissions,
    });
    if (permissions === "observe") return;
    const response =
      permissions === "allow"
        ? ({ behavior: "allow" } as const)
        : ({ behavior: "deny", message: "Denied by the agent-teams spike plugin (S5)." } as const);
    try {
      await paseo.agents.ref(agent.id).respondToPermission({ requestId: request.id, response });
      log("S5", "answered", { agentId: agent.id, requestId: request.id, behavior: response.behavior });
    } catch (error) {
      log("S5", "answer.error", { agentId: agent.id, requestId: request.id, error: String(error) });
    }
  });
  server.addHook("agent.permission.after", async ({ agent, requestId, resolution }) => {
    log("S5", "agent.permission.after", { agentId: agent.id, requestId, resolution });
  });

  log("lifecycle", "plugin.started", { config: readConfig() });
  return () => {
    disposed = true;
    log("lifecycle", "plugin.stopped");
  };
}
