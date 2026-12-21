// Signing a service in (G10, C4): when a member's read of Slack or Atlassian needs the user's sign-in, the orchestrator starts
// `opencode mcp auth <server>`, gives the user its link (or opens it), and waits until `opencode mcp list` shows the server connected.
// The CLI is behind `McpCli`, so the flow is tested with a fake service. Only servers `opencode mcp list` names are ever run.
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { defineAgentTool } from '@getpaseo/plugin/server';
import { z } from 'zod';
import { orchestratorMember } from '../model';
import { resolveRoleKind } from '../model/roleKind';
import { readGrantsOf, serviceName, serviceOf } from './grants';
import { failed, Identity, orchestratorCaller } from './identity';
import { readsOpen as readsOpenFor, rulesOf } from './policy';
import { MCP_AUTH_TOOL } from './prompt';
import type { TeamStore } from './store';

export interface McpServerStatus {
  name: string;
  status: string;
  connected: boolean;
}

/** One running `opencode mcp auth`: what it has printed so far, whether it ended (and how), and a way to stop it. */
export interface AuthRun {
  output(): string;
  /** Resolves with the exit code when the process ends. */
  exited: Promise<number | null>;
  stop(): void;
}

export interface McpCli {
  /** `cwd`: the team's project directory: a server configured for the project is only listed (and its sign-in only found) there. */
  list(cwd?: string): Promise<McpServerStatus[]>;
  /** `cwd`: the team's project directory, where opencode finds the project's MCP configuration. */
  startAuth(server: string, cwd?: string): AuthRun;
  open(url: string): Promise<void>;
}

const ANSI = /\u001b\[[0-9;]*[A-Za-z]/g;

/** `opencode mcp list`: one `✓ slack  connected` style line per server. */
export function parseMcpList(text: string): McpServerStatus[] {
  const found: McpServerStatus[] = [];
  for (const raw of text.replace(ANSI, '').split('\n')) {
    const line = /^\s*\S\s+(\S+)\s+(.+?)\s*$/.exec(raw);
    if (line) found.push({ name: line[1], status: line[2], connected: /^connected\b/i.test(line[2]) });
  }
  return found;
}

const LINK = /https?:\/\/[^\s"'<>)\]]+/;

export function opencodeCli(bin = process.env.OPENCODE_BIN || 'opencode'): McpCli {
  const run = promisify(execFile);
  return {
    list: async cwd => parseMcpList((await run(bin, ['mcp', 'list'], { timeout: 30_000, ...(cwd ? { cwd } : {}) })).stdout),
    startAuth(server, cwd) {
      const child = spawn(bin, ['mcp', 'auth', server], { stdio: ['ignore', 'pipe', 'pipe'], ...(cwd ? { cwd } : {}) });
      let text = '';
      child.stdout.on('data', chunk => { text += String(chunk); });
      child.stderr.on('data', chunk => { text += String(chunk); });
      const exited = new Promise<number | null>(resolve => { child.on('exit', code => resolve(code)); child.on('error', () => resolve(null)); });
      return { output: () => text.replace(ANSI, ''), exited, stop: () => { child.kill(); } };
    },
    open: async url => { await promisify(execFile)('open', [url]); },
  };
}

export type SignInState = 'connected' | 'waiting' | 'failed';

export interface SignInResult {
  service: string;
  server: string;
  state: SignInState;
  link?: string;
  note: string;
}

export interface SignInDeps {
  cli: McpCli;
  sleep?: (ms: number) => Promise<void>;
  pollMs?: number;
  log?: (message: string) => void;
}

export class McpSignIn {
  private readonly running = new Map<string, { run: AuthRun; link?: string }>();

  constructor(private readonly deps: SignInDeps) {}

  /** The sign-in state of a service: `connected`, or what `opencode mcp list` says. Undefined when no configured server belongs to it. */
  async status(service: string, cwd?: string): Promise<{ server: string; status: string; connected: boolean } | undefined> {
    const servers = (await this.deps.cli.list(cwd)).filter(s => serviceOf(s.name) === service);
    const server = servers.find(s => !s.connected) ?? servers[0];
    return server ? { server: server.name, status: server.status, connected: servers.every(s => s.connected) } : undefined;
  }

  /**
   * Makes sure `service` is signed in. Already connected: says so, starts nothing. Otherwise starts `opencode mcp auth` for the server
   * (once: a second call joins the run), gives its link (opening it when `open`), and waits up to `waitMs` for the server to show as
   * connected. A wait that runs out is `waiting` with the link, so the orchestrator can pass it on and call again.
   */
  async signIn(service: string, options: { open?: boolean; waitMs?: number; cwd?: string } = {}): Promise<SignInResult> {
    const { cli } = this.deps;
    const sleep = this.deps.sleep ?? (ms => new Promise<void>(resolve => setTimeout(resolve, ms)));
    const pollMs = this.deps.pollMs ?? 1500;
    const name = serviceName(service);
    const current = await this.status(service, options.cwd);
    if (!current) throw new Error(`No MCP server for ${name} is configured (opencode mcp list names: ${(await cli.list(options.cwd)).map(s => s.name).join(', ') || 'none'}).`);
    const { server } = current;
    if (current.connected) return { service, server, state: 'connected', note: `${name} is connected; nothing to sign in.` };

    const key = `${options.cwd ?? ''}\0${server}`;
    let entry = this.running.get(key);
    if (!entry) {
      entry = { run: cli.startAuth(server, options.cwd) };
      this.running.set(key, entry);
      this.deps.log?.(`${server}: opencode mcp auth started in ${options.cwd ?? 'the daemon\'s directory'} (${current.status})`);
    }
    const started = entry;
    let ended: number | null | undefined;
    void started.run.exited.then(code => { ended = code; });

    const deadline = (options.waitMs ?? 45_000) / pollMs;
    for (let i = 0; i <= deadline; i++) {
      if (!started.link) {
        const link = LINK.exec(started.run.output())?.[0];
        if (link) {
          started.link = link;
          if (options.open) await cli.open(link).catch(() => this.deps.log?.(`${server}: could not open the sign-in link`));
        }
      }
      const now = await this.status(service, options.cwd);
      if (now?.connected) {
        this.running.delete(key);
        started.run.stop();
        return { service, server, state: 'connected', ...(started.link ? { link: started.link } : {}), note: `${name} is signed in and connected.` };
      }
      if (ended !== undefined) {
        this.running.delete(key);
        if (ended !== 0) return { service, server, state: 'failed', note: `opencode mcp auth ${server} ended with code ${ended ?? 'none'} before ${name} connected. Its output is not repeated here (it can hold sign-in links); run \`opencode mcp auth ${server}\` in ${options.cwd ?? 'the project directory'} to see why.` };
      }
      if (i < deadline) await sleep(pollMs);
    }
    return {
      service, server, state: 'waiting', ...(started.link ? { link: started.link } : {}),
      note: started.link
        ? `${name} is not connected yet. Give the user this link to sign in, then call ${MCP_AUTH_TOOL} again to wait for it.`
        : `${name} sign-in was started but has printed no link yet (it may be waiting on a browser window on this Mac). Say so, then call ${MCP_AUTH_TOOL} again.`,
    };
  }
}

export function mcpAuthTool(store: TeamStore, signIn: McpSignIn, identity: Identity = new Identity({ store })) {
  return defineAgentTool({
    name: MCP_AUTH_TOOL,
    title: 'Sign an MCP service in',
    description: 'Orchestrator only. Signs a service (slack, atlassian) in when a member\'s access needs it: runs `opencode mcp auth <server>`, returns the sign-in link for the user (or opens it with open: true) and waits up to a minute for the server to show as connected. state "connected": done. state "waiting": give the user the link, then call again to keep waiting. Starts only for a service the user already let a member read (team_permission allow); otherwise it refuses. Give `member` to tell that member to carry on once the service is connected. Without `signIn` it only reports the state from `opencode mcp list`. Signing in grants no one access.',
    input: z.object({
      service: z.string().describe('slack or atlassian (or the server name in opencode mcp list)'),
      signIn: z.boolean().default(true).describe('false: only report the state'),
      open: z.boolean().optional().describe('Open the sign-in link in the user\'s browser'),
      member: z.string().optional().describe('The member that waits for this service: it is told to carry on once connected'),
      waitSeconds: z.number().min(0).max(120).optional(),
    }),
    execute: async (input, context) => {
      const caller = await orchestratorCaller(identity, MCP_AUTH_TOOL, context);
      if (failed(caller)) return caller;
      try {
        const service = serviceOf(input.service);
        if (!input.signIn) {
          const found = await signIn.status(service, caller.team.directory);
          return { text: JSON.stringify(found ? { service, server: found.server, state: found.connected ? 'connected' : 'not connected', status: found.status } : { service, state: 'no server configured' }) };
        }
        const { team } = caller;
        const readsOpen = readsOpenFor(rulesOf(team.charter), service) && (team.charter?.members ?? []).some(m => resolveRoleKind(m.kind, m.label, m.role) === 'communicator');
        if (!readsOpen && !team.members.some(m => readGrantsOf(team, m.label).includes(service))) {
          throw new Error(`No member of this team was let read ${serviceName(service)} yet, so nothing is signed in: ask the user, and call team_permission with their yes first. Nothing was started.`);
        }
        const waiter = input.member ? team.members.find(m => m.label === input.member && m.agentId !== orchestratorMember(team)?.agentId) : undefined;
        if (input.member && !waiter) throw new Error(`${input.member} is not a member of this team.`);
        const result = await signIn.signIn(service, { cwd: team.directory, ...(input.open !== undefined ? { open: input.open } : {}), ...(input.waitSeconds !== undefined ? { waitMs: input.waitSeconds * 1000 } : {}) });
        let told: string | undefined;
        if (waiter && result.state === 'connected') {
          await context.paseo.agents.ref(waiter.agentId).send(`[team signin] ${serviceName(service)} is signed in and connected now. Carry on with what you were doing and retry the ${serviceName(service)} call that failed.`, { activeTurnBehavior: 'queue' });
          told = waiter.label;
        }
        return { text: JSON.stringify({ ...result, ...(told ? { told } : {}) }) };
      } catch (error) {
        return { isError: true, text: (error as Error).message };
      }
    },
  });
}
