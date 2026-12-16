// The window manager: opens a pane for an opencode team member and closes it with the agent, through iterm-mcp's CLI.
import type { PaseoApi } from '@getpaseo/client';
import { ORCHESTRATOR_LABEL } from '../shared';

/** Runs the iterm-mcp CLI with these arguments and returns its stdout; rejects when it exits non-zero. */
export type CliRunner = (args: string[], signal?: AbortSignal) => Promise<string>;

export interface PaneRequest {
  agentId: string;
  /** The pane group: the team id. */
  group: string;
  /** The member's label. */
  title: string;
  cwd: string;
  /**
   * Only for the orchestrator of a spawned team (`team start --spawn`). The orchestrator of an adopted team is the user's own
   * session: no pane is ever opened for it, with or without this.
   */
  spawn?: boolean;
}

/** Whether the request is for the orchestrator's pane: the label is the title; iterm-mcp's own check reads the same word, trimmed and in any case. */
export const isOrchestratorPane = (request: Pick<PaneRequest, 'title'>): boolean => request.title.trim().toLowerCase() === ORCHESTRATOR_LABEL;

export interface WindowManagerOptions {
  run: CliRunner;
  /** How often to look for the agent's session id, and how many times. */
  poll?: { attempts: number; intervalMs: number };
  sleep?: (ms: number) => Promise<void>;
  log?: (message: string) => void;
}

const wait = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

export class WindowManager {
  private readonly poll: { attempts: number; intervalMs: number };
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly log: (message: string) => void;
  /** Agents closed while their pane was still being opened: the pane is closed as soon as it exists. */
  private readonly closedEarly = new Set<string>();
  private readonly opening = new Set<string>();

  constructor(private readonly options: WindowManagerOptions) {
    this.poll = options.poll ?? { attempts: 20, intervalMs: 500 };
    this.sleep = options.sleep ?? wait;
    this.log = options.log ?? (() => {});
  }

  /**
   * Opens `opencode --session <id>` in the team's pane group. The provider session id appears shortly after
   * `agent.create.after`, so it is polled for. Returns the pane id, or undefined when there is none to open
   * (no session id in time, or the agent was closed meanwhile).
   */
  async open(paseo: PaseoApi, request: PaneRequest, signal?: AbortSignal): Promise<string | undefined> {
    if (isOrchestratorPane(request) && !request.spawn) {
      this.log(`no pane for the orchestrator of ${request.group}: it is the user's own session (only a spawned team gets one)`);
      return undefined;
    }
    this.closedEarly.delete(request.agentId);
    this.opening.add(request.agentId);
    try {
      const ref = paseo.agents.ref(request.agentId);
      let sessionId: string | null = null;
      for (let attempt = 0; attempt < this.poll.attempts && !sessionId && !signal?.aborted; attempt++) {
        await ref.refresh();
        sessionId = ref.runtimeInfo?.sessionId ?? null;
        if (!sessionId) await this.sleep(this.poll.intervalMs);
      }
      if (!sessionId) {
        this.log(`no session id for ${request.agentId}; no pane opened`);
        return undefined;
      }
      if (this.closedEarly.has(request.agentId)) return undefined;
      const stdout = await this.options.run(
        ['pane', 'open', '--group', request.group, '--title', request.title, '--cwd', request.cwd, ...(request.spawn && isOrchestratorPane(request) ? ['--spawn'] : []), '--', 'opencode', '--session', sessionId],
        signal,
      );
      const paneId = stdout.trim().split('\n').pop()?.trim();
      if (!paneId) throw new Error(`pane open printed no pane id: ${JSON.stringify(stdout)}`);
      if (this.closedEarly.has(request.agentId)) {
        await this.close(request.agentId, paneId);
        return undefined;
      }
      return paneId;
    } finally {
      this.opening.delete(request.agentId);
      this.closedEarly.delete(request.agentId);
    }
  }

  /** Closes a pane. The CLI treats a pane that is already gone as done, so this is safe to repeat. */
  async close(agentId: string, paneId: string | undefined): Promise<void> {
    if (!paneId) {
      if (this.opening.has(agentId)) this.closedEarly.add(agentId);
      return;
    }
    await this.options.run(['pane', 'close', paneId]);
  }
}
