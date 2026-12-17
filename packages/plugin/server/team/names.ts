// What an agent is called where the user sees it: "<Label>: <what it is doing, at most 6 words>". The name follows the work: it
// is set when a member is launched or resumed and whenever it is sent a task. Set on the Paseo agent and on its opencode session
// (whose title opencode's TUI shows as the iTerm pane's title); cosmetic, so nothing here ever throws.
import type { PaseoApi } from '@getpaseo/client';
import { execCommand } from '@getpaseo/plugin/server';
import type { Team } from '../projects';
import { ORCHESTRATOR_LABEL } from '../shared';
import { isOpencode } from './providers';

export const MAX_SUMMARY_WORDS = 6;
/** A name is also a tab title: a summary longer than this is cut at a word. */
const MAX_SUMMARY_CHARS = 56;

const DANGLING = /^(?:a|an|the|in|on|of|to|for|and|or|with|at|by|from|into|then|so)$/i;

/** The text of a task message: a string, or the text parts of A2A parts. */
export function messageText(message: string | ReadonlyArray<{ text?: string }>): string {
  return typeof message === 'string' ? message : message.map(part => part.text ?? '').filter(Boolean).join('\n');
}

/** The line a summary is made from: the first heading, else the first line of prose (no fences, rules, or `[task ...]` headers). */
function headline(text: string): string {
  const lines = text.split('\n').map(line => line.trim());
  const heading = lines.find(line => /^#{1,6}\s+\S/.test(line));
  if (heading) return heading.replace(/^#{1,6}\s+/, '');
  let fenced = false;
  for (const line of lines) {
    if (line.startsWith('```')) { fenced = !fenced; continue; }
    if (fenced || !line || /^[-=*_]{3,}$/.test(line) || /^\[(task|team|permission)[^\]]*\]$/.test(line)) continue;
    return line.replace(/^\[(task|team|permission)[^\]]*\]\s*/, '').replace(/^(?:[-*+>]|\d+[.)])\s+/, '');
  }
  return '';
}

/**
 * At most `maxWords` words saying what a task is, made the same way every time: its first heading or first line, with the
 * markup, links, paths in brackets and polite openers taken off, cut at a word. Empty when the text has nothing to say.
 */
export function summarize(message: string | ReadonlyArray<{ text?: string }>, maxWords = MAX_SUMMARY_WORDS): string {
  const line = headline(messageText(message))
    .replace(/https?:\/\/github\.com\/[^/\s]+\/[^/\s]+\/pull\/(\d+)\S*/g, 'PR #$1')
    .replace(/https?:\/\/\S+/g, '')
    .replace(/\([^)]*\)|\[[^\]]*\]/g, '')
    .replace(/[`*_~"“”]/g, '')
    .replace(/^(?:please|pls|can you|could you|task|todo)\b[:,]?\s*/i, '')
    .replace(/\s+/g, ' ')
    .trim();
  const all = line.split(' ').filter(Boolean);
  const words: string[] = [];
  let length = 0;
  for (const word of all) {
    if (words.length >= maxWords || length + word.length + (words.length ? 1 : 0) > MAX_SUMMARY_CHARS) break;
    words.push(word);
    length += word.length + (words.length > 1 ? 1 : 0);
  }
  // A cut that ends on "in the" says nothing: those words go too.
  if (words.length < all.length) while (words.length > 1 && DANGLING.test(words[words.length - 1])) words.pop();
  return words.join(' ').replace(/[\s,;:.\-–—/]+$/, '');
}

const capitalized = (label: string): string => (label === ORCHESTRATOR_LABEL ? 'Orchestrator' : label);

/** "<Label>: <summary>", or the bare label when there is no summary. */
export function agentName(label: string, summary?: string): string {
  const said = summary?.trim();
  return said ? `${capitalized(label)}: ${said}` : capitalized(label);
}

const UUID_LIKE = /^[0-9a-f]{8}-[0-9a-f]{4}-/i;

/**
 * The orchestrator's summary: the project, then its current task (the last one it sent), `maxWords` words in all. A project
 * that is only an id says nothing and is left out; a project that fills the room leaves no task.
 */
export function orchestratorSummary(project: string, task?: string, maxWords = MAX_SUMMARY_WORDS): string {
  const name = UUID_LIKE.test(project.trim()) ? '' : summarize(project, maxWords);
  const room = maxWords - (name ? name.split(' ').length : 0);
  const doing = task && room >= 2 ? summarize(task, room) : '';
  return [name, doing].filter(Boolean).join(' · ');
}

/** Where an agent is, as far as naming it goes. */
export interface NameTarget {
  agentId: string;
  /** Its provider session; looked up when absent. */
  sessionId?: string | null;
  provider?: string;
}

export interface NamerDeps {
  /** Runs the `paseo` CLI. The SDK cannot rename an agent. */
  paseo?: (args: string[]) => Promise<void>;
  /** Runs the `opencode` CLI. */
  opencode?: (args: string[]) => Promise<void>;
  log?: (message: string) => void;
  /** Settings: false leaves every name as it is. */
  enabled?: () => Promise<boolean> | boolean;
}

const run = (command: string) => async (args: string[]): Promise<void> => {
  await execCommand(command, args, { timeout: 20_000 });
};

export class Namer {
  private readonly paseo: (args: string[]) => Promise<void>;
  private readonly opencode: (args: string[]) => Promise<void>;
  private readonly log: (message: string) => void;
  private readonly enabled: () => Promise<boolean> | boolean;
  /** The name each agent was last given, so a repeat costs nothing. */
  private readonly given = new Map<string, string>();
  /** The renames in flight, in order per agent: the last one asked for wins. */
  private readonly chain = new Map<string, Promise<void>>();

  constructor(deps: NamerDeps = {}) {
    this.paseo = deps.paseo ?? run(process.env.AGENT_TEAMS_PASEO_BIN || 'paseo');
    this.opencode = deps.opencode ?? run(process.env.AGENT_TEAMS_OPENCODE_BIN || 'opencode');
    this.log = deps.log ?? (() => {});
    this.enabled = deps.enabled ?? (() => true);
  }

  /**
   * Gives the agent `name`, in Paseo and (opencode) in its session, without waiting: the work that asked for it goes on. Returns
   * the promise for the ones that want to wait (tests).
   */
  rename(paseo: PaseoApi, target: NameTarget, name: string): Promise<void> {
    const previous = this.chain.get(target.agentId) ?? Promise.resolve();
    const next = previous.then(() => this.apply(paseo, target, name)).catch(error => { this.log(`could not name ${target.agentId} "${name}": ${(error as Error).message}`); });
    this.chain.set(target.agentId, next);
    void next.finally(() => { if (this.chain.get(target.agentId) === next) this.chain.delete(target.agentId); });
    return next;
  }

  /** Forgets what an agent was called, e.g. when it is archived: the next name is applied even if it is the same. */
  forget(agentId: string): void {
    this.given.delete(agentId);
  }

  private async apply(paseo: PaseoApi, target: NameTarget, name: string): Promise<void> {
    if (!(await this.enabled()) || this.given.get(target.agentId) === name) return;
    let { sessionId, provider } = target;
    if (provider === undefined || sessionId === undefined) {
      const ref = paseo.agents.ref(target.agentId);
      await ref.refresh();
      sessionId = sessionId ?? ref.runtimeInfo?.sessionId ?? null;
      provider = provider ?? ref.current()?.provider;
    }
    const failures: string[] = [];
    await this.paseo(['agent', 'update', target.agentId, '--name', name]).catch(error => failures.push(`Paseo: ${(error as Error).message}`));
    if (sessionId && provider && isOpencode(provider)) {
      await this.opencode(['api', 'patch', `/api/session/${sessionId}`, '--data', JSON.stringify({ title: name })]).catch(error => failures.push(`opencode: ${(error as Error).message}`));
    }
    if (failures.length) throw new Error(failures.join('; '));
    this.given.set(target.agentId, name);
  }
}

/** What a new task renames: the assignee, who is now doing it, and the orchestrator when it is the one sending. Members on another host keep their name (the CLI reaches this daemon only). */
export function nameForTask(namer: Namer, event: { paseo: PaseoApi; team: Team; from: { label: string; agentId: string }; to: string; text: string }): void {
  const { paseo, team, from, to, text } = event;
  if (from.label === ORCHESTRATOR_LABEL) {
    namer.rename(paseo, { agentId: from.agentId }, agentName(ORCHESTRATOR_LABEL, orchestratorSummary(team.name, text)));
  }
  if (to === ORCHESTRATOR_LABEL) return;
  const target = team.members.find(m => m.label === to);
  if (!target || target.serverId !== team.serverId) return;
  namer.rename(paseo, { agentId: target.agentId, provider: target.provider }, agentName(to, summarize(text)));
}
