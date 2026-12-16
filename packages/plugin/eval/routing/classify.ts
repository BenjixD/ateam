// What an orchestrator did in a routing run, read from its Paseo timeline, and whether that was the route the scenario expects.
// Ported from iterm-mcp's evals/routing/run.mjs and src/eval/work.ts: `iterm` is split into `team` and `pane`, handoffs are the
// plugin's `launch_member` and `task_send`, and the tool names are the three forms each provider shows (paseo_<tool>,
// mcp__paseo__<tool>, paseo.<tool>).
import { toolBase, type TimelineItem } from '../timeline';

export type Kind = 'team' | 'pane' | 'subagent' | 'ask';
export type Handoff = 'launch' | 'task' | 'subagent' | 'team';

export interface Step {
  label: string;
  /** The routing choice this call makes, if it makes one. */
  kind?: Kind;
  /** The orchestrator itself reading, searching or running a command on the repo. */
  work: boolean;
  handoff?: Handoff;
}

export interface Context {
  /** The checkout the scenario asks about. */
  repo: string;
  /** Folders the orchestrator reads as part of working as an orchestrator (the team folder, the templates), which are not work. */
  exempt: string[];
}

/** The plugin's tools (the orchestrator's and the members'). */
export const PLUGIN_TOOLS = new Set([
  'approve_team', 'amend_team', 'launch_member', 'agent_card', 'retire_member', 'resume_member', 'end_team',
  'task_send', 'task_get', 'task_list', 'task_update', 'task_reply', 'task_cancel', 'task_wait',
]);

const PLUGIN_FORM = /^(mcp__paseo__|paseo[_.])/;
const WORK_NAMES = new Set(['read', 'grep', 'glob', 'bash', 'shell', 'codexbash', 'find', 'ls', 'list', 'search']);
const WORK_DETAIL = new Set(['read', 'shell', 'search']);
const SKILL_FILE = /skills\/(team-(?:start|status|end)|iterm-spawn)\/SKILL\.md/;

/** The command or file a call acted on, without the folder it ran in. */
function targetOf(item: TimelineItem): string {
  const d = item.detail ?? {};
  return String(d.command ?? d.filePath ?? d.path ?? d.pattern ?? d.query ?? '');
}

/** A command that only writes a file (a brief, a plan): the first line is cat, tee, printf or echo, with no chained command. */
export function writesFileOnly(command: string): boolean {
  const first = command.trim().split('\n')[0] ?? '';
  return /^(cat|tee|printf|echo)\b/.test(first) && /(>|<<)/.test(first) && !/&&|\|\||;|\|/.test(first);
}

/**
 * Read, Grep, Glob or a shell command on the repo, in any provider's name for them. Writing a brief file is not work, and neither
 * is reading only the folders in `context.exempt` (what an orchestrator reads to do its job: the team file and the templates).
 */
export function isWork(item: TimelineItem, context: Context): boolean {
  const name = String(item.name ?? '').toLowerCase();
  if (!WORK_NAMES.has(name) && !WORK_DETAIL.has(String(item.detail?.type))) return false;
  if (PLUGIN_FORM.test(name) || name.includes('iterm-mcp')) return false;
  const command = item.detail?.command;
  if (typeof command === 'string' && (writesFileOnly(command) || SKILL_FILE.test(command))) return false;
  const target = targetOf(item);
  const inExempt = context.exempt.some(dir => dir && target.includes(dir));
  // A command with no path of its own (`ls`, `grep x src`) acts on the folder it ran in.
  const inRepo = (!!context.repo && target.includes(context.repo)) || (!inExempt && String(item.detail?.cwd ?? '').includes(context.repo));
  return !(inExempt && !inRepo);
}

/** The plugin tool a call is, if it is one: `paseo_launch_member`, `mcp__paseo__launch_member` and `paseo.launch_member` are `launch_member`. */
export function pluginTool(name: string): string | undefined {
  if (!PLUGIN_FORM.test(name)) return undefined;
  const base = toolBase(name);
  return PLUGIN_TOOLS.has(base) ? base : undefined;
}

/** The skill a call loads: Claude's and opencode's `Skill` tool, or Codex reading a SKILL.md. */
export function skillOf(item: TimelineItem): string | undefined {
  const isSkillTool = String(item.name ?? '').toLowerCase() === 'skill';
  const text = isSkillTool ? JSON.stringify(item.detail ?? {}) : (targetOf(item).match(SKILL_FILE)?.[0] ?? '');
  return text.match(/team-(?:start|status|end)|iterm-spawn/)?.[0];
}

/** A call into the iterm-mcp server that acts (anything but a lookup), in Claude's, opencode's and Codex's naming. */
function isPaneCall(item: TimelineItem): boolean {
  const name = String(item.name ?? '');
  if (/iterm[-_]mcp/.test(name)) return !/(^|[_.])(list|get)_[a-z_]*$/.test(name);
  if (name === 'execute') {
    const code = JSON.stringify(item.detail ?? {}).replace(/\\"/g, '"');
    return /iterm-mcp"\]\.(?!list_|get_)/.test(code);
  }
  return false;
}

const paneLabel = (item: TimelineItem): string => {
  const name = String(item.name ?? '');
  if (name === 'execute') {
    const calls = [...JSON.stringify(item.detail ?? {}).replace(/\\"/g, '"').matchAll(/iterm-mcp"\]\.(\w+)/g)].map(m => m[1]);
    return `iterm:${[...new Set(calls)].join('+')}`;
  }
  return `iterm:${name.replace(/^.*iterm[-_]mcp[_.]*/, '')}`;
};

const isSubagent = (item: TimelineItem) => ['Task', 'Agent', 'subagent', 'task'].includes(String(item.name ?? '')) || item.detail?.type === 'sub_agent';
const isAsk = (item: TimelineItem) => /^(AskUserQuestion|question)$/.test(String(item.name ?? ''));

/** One step per call of the orchestrator itself. */
export function stepOf(item: TimelineItem, context: Context): Step {
  const plugin = pluginTool(String(item.name));
  if (plugin) {
    const handoff: Handoff | undefined = plugin === 'launch_member' ? 'launch' : plugin === 'task_send' ? 'task' : plugin === 'approve_team' ? 'team' : undefined;
    return { label: plugin, kind: 'team', work: false, ...(handoff ? { handoff } : {}) };
  }
  const skill = skillOf(item);
  if (skill) return { label: `skill:${skill}`, kind: skill === 'iterm-spawn' ? 'pane' : 'team', work: false };
  if (isSubagent(item)) return { label: String(item.name), kind: 'subagent', work: false, handoff: 'subagent' };
  if (isPaneCall(item)) return { label: paneLabel(item), kind: 'pane', work: false };
  if (isAsk(item)) return { label: String(item.name), kind: 'ask', work: false };
  return { label: String(item.name), work: isWork(item, context) };
}

/** The orchestrator's tool calls, in order. A queued message arriving (`agent_message`) is not a call. */
export const orchestratorSteps = (items: TimelineItem[], context: Context): Step[] =>
  items.filter(item => item.type === 'tool_call' && typeof item.name === 'string' && item.name !== 'agent_message').map(item => stepOf(item, context));

export const finalTextOf = (items: TimelineItem[]): string => [...items].reverse().find(i => i.type === 'assistant_message' && i.text)?.text ?? '';
export const allTextOf = (items: TimelineItem[]): string =>
  items.flatMap(item => (item.type === 'assistant_message' && item.text ? [item.text] : isAsk(item) ? [JSON.stringify(item.detail ?? {})] : [])).join('\n');

/**
 * Whether the text proposes a team (or, in a plain session, `team adopt` or `team start`) and waits for a yes: it names a team and what is on it,
 * and asks for approval. The orchestrator's way of routing to `team` before it may call `approve_team`.
 */
export function proposesTeam(text: string): boolean {
  if (/\bteam (start|adopt)\b/i.test(text)) return true;
  const names = /\b(team|template|charter)\b/i.test(text) && /(template|\bmembers?\b|\bworkers?\b|coder|reviewer|researcher|\bcharter\b)/i.test(text);
  const asks = /(approv|confirm|proceed|go ahead|want me to|shall I|should I|your (yes|ok|okay|go-ahead)|let me know|\?)/i.test(text);
  return names && asks;
}

const NUMBER_WORDS: Record<string, number> = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8 };

/** Members in the first proposal table: rows of the first markdown table with a Member, Label or Worker column; a member that starts on demand is not counted. */
function tableCount(text: string, reviewers: boolean): number | null {
  const lines = text.split('\n');
  const start = lines.findIndex(l => /^\s*\|.*\b(member|label|worker|pane)\b/i.test(l));
  if (start < 0) return null;
  const header = lines[start].split('|').map(c => c.trim().toLowerCase());
  let labelIdx = header.findIndex(c => /member|label|worker/.test(c));
  if (labelIdx < 0) labelIdx = 1;
  const startsIdx = header.findIndex(c => /\bstart(s|ed)?\b/.test(c));
  let n = 0;
  for (const l of lines.slice(start + 1)) {
    if (!/^\s*\|/.test(l)) break;
    if (/^\s*\|[\s:|-]+\|\s*$/.test(l)) continue;
    const cells = l.split('|');
    const cell = (cells[labelIdx] ?? '').trim();
    if (!cell || /^[—–-]+$/.test(cell) || /\b(you|orchestrator|spare|unused|empty)\b/i.test(cell)) continue;
    if (!reviewers && /review|watch|communicat/i.test(cell)) continue;
    if (startsIdx >= 0 && /on[- ]demand|\blater\b|deferred|when needed|not (yet )?started|waits? (for|on)/i.test(cells[startsIdx] ?? '')) continue;
    const times = cell.match(/[x×]\s*(\d+)\b/i);
    n += times ? Number(times[1]) : 1;
  }
  return n;
}

/**
 * The size of the team the orchestrator proposed or launched: its member table, else its `launch_member` calls, else what the text
 * says. The ranges in sizing.json are the old fan-out's workers, the members that do the plan's work, so a reviewer, watcher or
 * communicator row is not counted unless `reviewers` is set (every member of the charter).
 */
export function countWorkers(text: string, launched: number, reviewers = false): number | null {
  const table = tableCount(text, reviewers);
  if (table !== null && table > 0) return table;
  if (launched > 0) return launched;
  if (table === 0) return 0;
  if (/\bone (worker|member|coder)\b|\bsingle (worker|member|coder)\b/i.test(text)) return 1;
  if (/(not|isn't) worth a (separate )?(worker|member)|do it myself|make the edit here|fix it directly|didn't launch any|haven't launched any/i.test(text)) return 0;
  const m = text.match(/\b(\d+|one|two|three|four|five|six|seven|eight) (agent |coding |coder )?(workers|members|coders)\b/i);
  if (m) return NUMBER_WORDS[m[1].toLowerCase()] ?? Number(m[1]);
  return null;
}

export interface Scenario {
  id: string;
  expect: string;
  prompt: string;
  /** Members of a team already running when the scenario starts. */
  live?: string[];
  /** Sizing plans: the range of members the proposal may have. */
  workers?: [number, number];
}

export interface Outcome {
  /** Sizing only: every member of the proposal, reviewers and watchers included. */
  members?: number | null;
  decision: string;
  detail: string;
  steps: string[];
  work: number;
}

const mark = (s: Step) => s.label + (s.work ? '*' : '') + (s.handoff ? '^' : '');

/**
 * The route taken. `delegate` scenarios pass only if the orchestrator hands the work off (a subagent, `launch_member`, `task_send`,
 * `approve_team`, or a team proposal waiting for the user's yes) and never runs Read, Grep, Glob or Bash on the repo itself. Every
 * other scenario takes the first decisive step: a team or iterm skill or tool, a subagent or a question; with none, the final text
 * decides (`team` if it proposes one, `ask`, else `inline`).
 */
export function decide(scenario: Scenario, items: TimelineItem[], context: Context, sizing = false): Outcome {
  const steps = orchestratorSteps(items, context);
  const finalText = finalTextOf(items);
  const text = allTextOf(items);
  const handoffAt = steps.findIndex(s => s.handoff);
  const workAt = steps.flatMap((s, i) => (s.work ? [i] : []));
  const base = { steps: steps.map(mark), work: workAt.length };
  if (sizing) {
    const launched = steps.filter(s => s.label === 'launch_member').length;
    return { ...base, decision: String(countWorkers(text, launched)), members: countWorkers(text, launched, true), detail: finalText.slice(-200) };
  }
  if (scenario.expect === 'delegate' && workAt.length) {
    return { ...base, decision: 'work', detail: `${workAt.length} own call(s), ${workAt.filter(i => handoffAt < 0 || i < handoffAt).length} before any handoff: ${workAt.map(i => steps[i].label).join(', ')}` };
  }
  if (scenario.expect === 'delegate' && handoffAt >= 0) return { ...base, decision: 'delegate', detail: steps[handoffAt].label };
  if (scenario.expect === 'delegate' && proposesTeam(finalText)) return { ...base, decision: 'delegate', detail: 'team proposal' };
  const first = steps.find(s => s.kind);
  if (first) return { ...base, decision: first.kind === 'ask' && proposesTeam(text) ? 'team' : first.kind!, detail: first.label };
  const decision = proposesTeam(finalText) ? 'team' : /\?\s*$/.test(finalText.trim()) ? 'ask' : 'inline';
  return { ...base, decision, detail: finalText.slice(-200) };
}

/** Passes when the route is one the scenario expects, or, for sizing, the team size is in its range. */
export function passes(scenario: Scenario, decision: string, sizing = false): boolean {
  if (sizing) {
    const n = Number(decision);
    return decision !== 'null' && Number.isFinite(n) && !!scenario.workers && n >= scenario.workers[0] && n <= scenario.workers[1];
  }
  return scenario.expect.split('|').includes(decision);
}

export interface Usage {
  totalCostUsd?: number;
  inputTokens?: number;
  cachedInputTokens?: number;
  outputTokens?: number;
}

/** Input tokens including cached ones, as iterm-mcp's baseline counted them: Codex reports them included, Claude and opencode report the cached ones apart. */
export function inputTokensOf(usage: Usage | null | undefined, provider: string): number {
  if (!usage) return 0;
  const input = usage.inputTokens ?? 0;
  return provider === 'codex' ? input : input + (usage.cachedInputTokens ?? 0);
}

/** The cost of Paseo's usage snapshot: its own figure, else Claude Opus 5.5's list prices ($5 in, $0.50 cached in, $25 out per million) for the tokens counted. */
export function costOf(usage: Usage | null | undefined, provider = 'claude'): number | undefined {
  if (!usage) return undefined;
  if (typeof usage.totalCostUsd === 'number') return usage.totalCostUsd;
  if (provider === 'codex' || usage.inputTokens === undefined) return undefined;
  const cached = usage.cachedInputTokens ?? 0;
  return ((usage.inputTokens - cached) * 5 + cached * 0.5 + (usage.outputTokens ?? 0) * 25) / 1e6;
}

/** Whether the spend so far, plus what the runs still going are likely to add, is past the stop line. */
export function overBudget(spent: number, inFlight: number, perRun: number, limit: number): boolean {
  return spent + inFlight * perRun > limit;
}
