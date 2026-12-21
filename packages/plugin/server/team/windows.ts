// The window manager: opens a pane for an opencode team member (when the user clicks the member in the sidebar; the plugin opens none on its
// own) and closes it with the agent, through iterm-mcp's CLI.
import type { PaseoApi } from '@getpaseo/client';
import { ORCHESTRATOR_LABEL, sleep } from '../shared';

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
  /** Show the session's transcript in a pager instead of attaching opencode to it: for a member whose agent is closed, which must not be run again. */
  readOnly?: boolean;
}

/** Prints an exported opencode session as plain text; the reader of a closed member's pane. Anything it does not know it leaves out. */
const TRANSCRIPT_SCRIPT = [
  "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{",
  "const j=JSON.parse(s);const o=[];o.push('# '+((j.info&&j.info.title)||'session')+' (read only: this agent is closed)','');",
  "for(const m of j.messages||[]){",
  "if(m.type==='user'){o.push('## user',String(m.text||''),'');continue}",
  "const parts=Array.isArray(m.content)?m.content:[];",
  "const text=parts.filter(p=>p&&p.type==='text'&&p.text).map(p=>p.text).join('\\n');",
  "const tools=parts.filter(p=>p&&p.type==='tool').map(p=>'[tool: '+(p.name||p.tool||'?')+']').join(' ');",
  "if(text||tools)o.push('## '+(m.type||'assistant'),text,tools,'')}",
  "console.log(o.join('\\n'))})",
].join('');

/** The command a pane runs for the session: opencode on it, or (read only) its transcript in `less`. Quoted word by word by iterm-mcp. */
export const paneCommand = (sessionId: string, readOnly?: boolean): string[] =>
  readOnly ? ['sh', '-c', 'opencode session export "$1" | node -e "$2" | less -R', 'sh', sessionId, TRANSCRIPT_SCRIPT] : ['opencode', '--session', sessionId];

/** Whether the request is for the orchestrator's pane: the label is the title; iterm-mcp's own check reads the same word, trimmed and in any case. */
const isOrchestratorPane = (request: Pick<PaneRequest, 'title'>): boolean => request.title.trim().toLowerCase() === ORCHESTRATOR_LABEL;

export interface WindowManagerOptions {
  run: CliRunner;
  /** How often to look for the agent's session id, and how many times. */
  poll?: { attempts: number; intervalMs: number };
  sleep?: (ms: number) => Promise<void>;
  log?: (message: string) => void;
}

export class WindowManager {
  private readonly poll: { attempts: number; intervalMs: number };
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly log: (message: string) => void;
  /** Agents closed while their pane was still being opened: the pane is closed as soon as it exists. */
  private readonly closedEarly = new Set<string>();
  private readonly opening = new Set<string>();

  constructor(private readonly options: WindowManagerOptions) {
    this.poll = options.poll ?? { attempts: 20, intervalMs: 500 };
    this.sleep = options.sleep ?? sleep;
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
        ['pane', 'open', '--group', request.group, '--title', request.title, '--cwd', request.cwd, ...(request.spawn && isOrchestratorPane(request) ? ['--spawn'] : []), '--', ...paneCommand(sessionId, request.readOnly)],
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

  /** Opens a pane that runs a command, with no session to look for (what a claude or codex member's pane is, and a remote member's snapshot). Returns the pane id. */
  async openCommand(request: { group: string; title: string; cwd: string; command: string[] }, signal?: AbortSignal): Promise<string> {
    const stdout = await this.options.run(['pane', 'open', '--group', request.group, '--title', request.title, '--cwd', request.cwd, '--', ...request.command], signal);
    const paneId = stdout.trim().split('\n').pop()?.trim();
    if (!paneId) throw new Error(`pane open printed no pane id: ${JSON.stringify(stdout)}`);
    return paneId;
  }

  /** Opens a pane that shows a text file in a pager (a snapshot of a session that cannot be attached to). Returns the pane id. */
  openFile(request: { group: string; title: string; cwd: string; file: string }, signal?: AbortSignal): Promise<string> {
    return this.openCommand({ group: request.group, title: request.title, cwd: request.cwd, command: ['sh', '-c', 'less -R "$1"', 'sh', request.file] }, signal);
  }

  /** The ids of the panes iTerm has now, or undefined when the CLI cannot say (iTerm not running, a CLI that does not know `pane list`). */
  async list(): Promise<Set<string> | undefined> {
    try {
      const parsed: unknown = JSON.parse(await this.options.run(['pane', 'list', '--json']));
      if (!Array.isArray(parsed)) return undefined;
      return new Set(parsed.flatMap(pane => (pane && typeof (pane as { sessionId?: unknown }).sessionId === 'string' ? [(pane as { sessionId: string }).sessionId] : [])));
    } catch (error) {
      this.log(`could not list the panes: ${(error as Error).message}`);
      return undefined;
    }
  }

  /** Brings the pane's window and tab to the front; rejects when no pane has that id. */
  async focus(paneId: string): Promise<void> {
    await this.options.run(['pane', 'focus', paneId]);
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
