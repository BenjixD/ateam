// Agent tools that make the spikes reachable from a conversation. Each logs what it saw.
import { defineAgentTool } from "@getpaseo/plugin/server";
import { z } from "zod";
import { clip, log } from "./log";

const json = (value: unknown) => ({ text: JSON.stringify(value, null, 2), structuredContent: value });
const failure = (spike: string, error: unknown) => {
  log(spike, "error", { error: String(error) });
  return { text: String(error), isError: true };
};

/** S3: do plugin tools reach the agent, and who does Paseo say is calling? */
export const whoami = defineAgentTool({
  name: "spike_whoami",
  description: "Spike S3: report which agent Paseo says is calling this tool.",
  input: z.object({}),
  async execute(_input, { agent }) {
    log("S3", "tool.called", { agentId: agent.id, provider: agent.provider, title: agent.title, metadata: agent.metadata });
    return json({ id: agent.id, provider: agent.provider, title: agent.title, workspaceId: agent.workspaceId, metadata: agent.metadata });
  },
});

/** S1: what does Paseo know about an agent's provider session? */
export const runtime = defineAgentTool({
  name: "spike_runtime",
  description: "Spike S1: show an agent's runtime info (provider session id). Defaults to the caller.",
  input: z.object({ agentId: z.string().optional() }),
  async execute({ agentId }, { agent, paseo }) {
    try {
      const ref = paseo.agents.ref(agentId ?? agent.id);
      await ref.refresh();
      const info = { id: ref.id, status: ref.status, cwd: ref.cwd, runtimeInfo: ref.runtimeInfo };
      log("S1", "runtime", info);
      return json(info);
    } catch (error) {
      return failure("S1", error);
    }
  },
});

/** S4: send several prompts to another agent, possibly while it is busy. */
export const send = defineAgentTool({
  name: "spike_send",
  description: "Spike S4: send `count` numbered prompts to agent `to` back to back, and report its status before each.",
  input: z.object({ to: z.string(), text: z.string(), count: z.number().int().min(1).max(5).default(2) }),
  async execute({ to, text, count }, { agent, paseo }) {
    try {
      const ref = paseo.agents.ref(to);
      const sent: Array<{ n: number; statusBefore: unknown }> = [];
      for (let n = 1; n <= count; n++) {
        await ref.refresh();
        const statusBefore = ref.status;
        await ref.send(`[spike S4 from ${agent.id}, message ${n} of ${count}] ${text}`, { activeTurnBehavior: "queue", sourceAgentId: agent.id });
        sent.push({ n, statusBefore });
        log("S4", "sent", { from: agent.id, to, n, statusBefore });
      }
      return json({ to, sent, next: "Check the receiver's conversation: are all messages there, in order, each answered?" });
    } catch (error) {
      return failure("S4", error);
    }
  },
});

/** S7 and S8: the connected hosts this daemon knows. */
export const hosts = defineAgentTool({
  name: "spike_hosts",
  description: "Spikes S7 and S8: list this daemon's connected hosts.",
  input: z.object({}),
  async execute(_input, { paseo }) {
    try {
      const directory = await paseo.hosts.list();
      log("S7", "hosts", { directory });
      return json(directory);
    } catch (error) {
      return failure("S7", error);
    }
  },
});

/** S7: create an agent on a connected host and wait for its first turn. */
export const remoteRun = defineAgentTool({
  name: "spike_remote_run",
  description:
    "Spike S7: create an agent on connected host `serverId` (provider as `provider/model`, `cwd` on that host), send `prompt`, wait for it to finish and return its status. Then check which plugins' hooks ran on each host.",
  input: z.object({ serverId: z.string(), provider: z.string(), cwd: z.string(), prompt: z.string() }),
  async execute({ serverId, provider, cwd, prompt }, { agent, paseo, signal }) {
    const remote = await paseo.hosts.client(serverId);
    try {
      const child = await remote.agents.create({
        config: { provider },
        cwd,
        title: `spike S7 from ${agent.id}`,
        metadata: { "agentTeamsSpike.parent": agent.id },
      });
      log("S7", "remote.created", { serverId, remoteAgentId: child.id });
      if (signal.aborted) return json({ serverId, remoteAgentId: child.id, aborted: true });
      const result = await child.run(prompt);
      log("S7", "remote.finished", { serverId, remoteAgentId: child.id, result: clip(result, 1000) });
      return json({ serverId, remoteAgentId: child.id, result });
    } catch (error) {
      return failure("S7", error);
    } finally {
      await remote.dispose();
    }
  },
});

/** S8: what does a connected host's API offer? Looking for any way to reach that host's plugins. */
export const remoteApi = defineAgentTool({
  name: "spike_remote_api",
  description: "Spike S8: list the API groups and methods available on connected host `serverId`.",
  input: z.object({ serverId: z.string() }),
  async execute({ serverId }, { paseo }) {
    const remote = await paseo.hosts.client(serverId);
    try {
      const surface: Record<string, string[]> = {};
      for (const [key, value] of Object.entries(remote)) {
        surface[key] = value && typeof value === "object" ? Object.keys(value) : [typeof value];
      }
      log("S8", "remote.api", { serverId, surface });
      return json(surface);
    } catch (error) {
      return failure("S8", error);
    } finally {
      await remote.dispose();
    }
  },
});

export const SPIKE_TOOLS = [whoami, runtime, send, hosts, remoteRun, remoteApi];
