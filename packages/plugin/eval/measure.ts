// What a team member pays for on every turn, in bytes and ~tokens (bytes / 4): the plugin's tool schemas as each provider
// receives them, the charter text in the system prompt, and the Paseo tools that are still on for a member.
//   npm run measure            table
//   npm run measure -- --json  machine-readable
// Runs offline: the tools are built with a throwaway state folder and nothing is sent to Paseo.
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { execFileSync } from 'node:child_process';
import { z } from 'zod';
import type { AgentToolDefinition } from '@getpaseo/plugin/server';
import { ORCHESTRATOR_LABEL } from '../server/shared';
import { TaskService, TaskStore } from '../server/tasks';
import { launchMemberTool } from '../server/team/launch';
import { buildTeamPrompt } from '../server/team/prompt';
import { ORCHESTRATION_TOOLS } from '../server/team/providers';
import { TeamStore } from '../server/team/store';
import { agentCardTool, taskTools } from '../server/team/taskTools';
import { Retirer } from '../server/team/retire';
import { endTeamTool, resumeMemberTool, retireMemberTool } from '../server/team/retireTools';
import { approveTeamTool } from '../server/team/tools';
import { buildCharter, markCharterMember } from '../server/teams';
import { parseTemplate } from '../server/teams/format';
import type { Team } from '../server/projects';

const bytes = (text: string) => Buffer.byteLength(text, 'utf8');
const tokens = (n: number) => Math.round(n / 4);
const json = (value: unknown) => JSON.stringify(value);

interface Row { group: string; name: string; bytes: number | null; note?: string }
const rows: Row[] = [];
const add = (group: string, name: string, text: string | null, note?: string) => rows.push({ group, name, bytes: text === null ? null : bytes(text), note });

/** The three names a plugin tool has: opencode, Claude and Codex show the same tool under a different name. */
const FORMS: Array<[string, (tool: string) => string]> = [
  ['opencode paseo_<tool>', t => `paseo_${t}`],
  ['Claude mcp__paseo__<tool>', t => `mcp__paseo__${t}`],
  ['Codex paseo.<tool>', t => `paseo.${t}`],
];

const schemaOf = (tool: AgentToolDefinition) => ({ type: 'object', ...z.toJSONSchema(tool.input as z.ZodType, { target: 'draft-2020-12', io: 'input' }) });

function toolsList(tools: AgentToolDefinition[], name: (tool: string) => string): string {
  return json(tools.map(tool => ({ name: name(tool.name), description: tool.description, inputSchema: schemaOf(tool) })));
}

/** Paseo's own agent tools for a team member: the catalog minus the orchestration group the team provider turns off. */
async function paseoTools(): Promise<Array<{ name: string; description?: string; inputSchema: unknown }>> {
  const cli = realpathSync(execFileSync('which', ['paseo'], { encoding: 'utf8' }).trim());
  const root = join(cli, '..', '..', 'node_modules', '@getpaseo', 'server', 'dist', 'server', 'server', 'agent', 'tools');
  if (!existsSync(root)) throw new Error(`no Paseo server code at ${root}`);
  const load = (file: string) => import(pathToFileURL(join(root, file)).href);
  const { createPaseoAgentToolManifest } = await load('paseo-tools.js');
  const { serializePaseoToolInputParameters } = await load('paseo-tool-serialization.js');
  const stub: any = new Proxy(function () {}, { get: (_t, key) => (key === 'child' ? () => stub : stub), apply: () => stub });
  const manifest = createPaseoAgentToolManifest({
    agentManager: stub, agentStorage: stub, terminalManager: stub, workspaceScripts: stub, scheduleService: stub, providerSnapshotManager: stub,
    daemonConfigStore: stub, callerAgentId: 'measure', logger: stub, serverId: 'measure',
    paseoToolPolicy: { disabledTools: [...ORCHESTRATION_TOOLS] },
  });
  return [...manifest.tools].map(([name, tool]: [string, any]) => ({ name, description: tool.description, inputSchema: serializePaseoToolInputParameters(tool) }));
}

/** A skill pays twice: its name and description sit in the model's skill list every turn, and its whole file comes in when the skill loads. */
function measureSkills(): void {
  const root = fileURLToPath(new URL('../', import.meta.url));
  const files: Array<[string, string]> = ['team-start', 'team-status', 'team-end'].map(name => [name, join(root, 'skills', name, 'SKILL.md')]);
  files.push(['iterm-spawn (D8 fixture, shell panes only)', join(root, 'eval', 'routing', 'fixtures', 'iterm-spawn', 'SKILL.md')]);
  const texts = files.map(([name, file]) => [name, readFileSync(file, 'utf8')] as const);
  for (const [name, text] of texts) {
    const front = text.match(/^---\n([\s\S]*?)\n---/)?.[1] ?? '';
    add('every turn: skill list (name + description)', name, `- ${name.split(' ')[0]}: ${front.match(/^description: (.*)$/m)?.[1] ?? ''}`);
  }
  for (const [name, text] of texts) add('when loaded: whole skill file', name, text);
}
measureSkills();

const dir = mkdtempSync(join(tmpdir(), 'agent-teams-measure-'));
try {
  const store = new TeamStore(join(dir, 'teams'));
  const tasks = new TaskService({ store: new TaskStore(id => store.folder(id)), teams: store });
  const member = taskTools(tasks);
  // Only the tools' schemas are measured: the retirer never runs.
  const retirer = new Retirer({ store, tasks, windows: {} as never, openPanes: async () => false });
  const orchestrator = [...member, approveTeamTool(store, async () => dir), launchMemberTool({ store, tasks }), agentCardTool(tasks), retireMemberTool(store, retirer), resumeMemberTool(store, retirer), endTeamTool(store, retirer)];

  for (const [form, name] of FORMS) {
    add('every turn: plugin tools', `members: ${member.length} tools, ${form}`, toolsList(member, name));
    add('every turn: plugin tools', `orchestrator: ${orchestrator.length} tools, ${form}`, toolsList(orchestrator, name));
  }
  for (const tool of orchestrator) add('each tool (opencode form)', `paseo_${tool.name}`, toolsList([tool], t => `paseo_${t}`));

  const parsed = parseTemplate(readFileSync(fileURLToPath(new URL('../eval/scenarios/guess-game/template.md', import.meta.url)), 'utf8'));
  if (!parsed.template) throw new Error(parsed.errors.join('; '));
  const charter = buildCharter(parsed.template, undefined, '2026-01-01T00:00:00.000Z');
  charter.members.forEach(m => markCharterMember(charter, m.label, 'active', undefined, undefined));
  const team: Team = {
    id: 'guess', name: 'guess', workspaceId: 'w', directory: dir, serverId: 's', charter, createdAt: '', members: [],
  };
  const teamFile = join(dir, 'TEAM.md');
  const prompt = (label: string, withCharter = true) => buildTeamPrompt({ meta: { project: 'guess', label }, team: withCharter ? team : undefined, teamFile, templatesDir: join(dir, 'templates') });
  add('every turn: system prompt', 'orchestrator, charter approved (guess-game)', prompt(ORCHESTRATOR_LABEL));
  add('every turn: system prompt', 'orchestrator, before approval', prompt(ORCHESTRATOR_LABEL, false));
  add('every turn: system prompt', 'member p1 (guess-game charter)', prompt('p1'));

  try {
    const paseo = await paseoTools();
    add('every turn: Paseo tools still on', `${paseo.length} tools (${paseo.map(t => t.name).join(', ')})`, json(paseo), 'schedules; opencode form adds a "paseo_" prefix to each name');
  } catch (error) {
    add('every turn: Paseo tools still on', 'could not load', null, String((error as Error).message).slice(0, 80));
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}

const num = (n: number | null) => (n === null ? '-' : n.toLocaleString('en-US'));
const memberForm = rows.find(r => r.name.startsWith('members: ') && r.name.includes('opencode'));
const orchForm = rows.find(r => r.name.startsWith('orchestrator: ') && r.name.includes('opencode'));
const memberPrompt = rows.find(r => r.name.startsWith('member p1'));
const orchPrompt = rows.find(r => r.name.startsWith('orchestrator, charter'));
const paseoRow = rows.find(r => r.group === 'every turn: Paseo tools still on');
const sum = (...r: Array<Row | undefined>) => r.reduce((n, x) => n + (x?.bytes ?? 0), 0);
const skillList = rows.filter(r => r.group.startsWith('every turn: skill list') && !r.name.startsWith('iterm-spawn'));
const skillFiles = rows.filter(r => r.group.startsWith('when loaded') && !r.name.startsWith('iterm-spawn'));
const totals = { member: sum(memberForm, memberPrompt, paseoRow), orchestrator: sum(orchForm, orchPrompt, paseoRow) };

if (process.argv.includes('--json')) {
  console.log(JSON.stringify({ rows, skills: { listedEveryTurn: { bytes: sum(...skillList), tokens: tokens(sum(...skillList)) }, allLoaded: { bytes: sum(...skillFiles), tokens: tokens(sum(...skillFiles)) } }, paidEveryTurn: { member: { bytes: totals.member, tokens: tokens(totals.member) }, orchestrator: { bytes: totals.orchestrator, tokens: tokens(totals.orchestrator) } } }, null, 2));
} else {
  const width = Math.max(...rows.map(r => r.name.length).filter(n => n < 80), 40);
  let group = '';
  for (const row of rows) {
    if (row.group !== group) { group = row.group; console.log(`\n${group.toUpperCase()}`); }
    const name = row.name.length > 80 ? `${row.name.slice(0, 77)}...` : row.name;
    console.log(`  ${name.padEnd(width)} ${num(row.bytes).padStart(8)} B ${num(row.bytes === null ? null : tokens(row.bytes)).padStart(7)} tok${row.note ? `  ${row.note}` : ''}`);
  }
  console.log(`\nTHE THREE TEAM SKILLS: ~${num(tokens(sum(...skillList)))} tokens (${num(sum(...skillList))} B) of listing every turn; ~${num(tokens(sum(...skillFiles)))} tokens (${num(sum(...skillFiles))} B) if all three are loaded`);
  console.log(`\nPAID EVERY TURN (opencode form): member ~${num(tokens(totals.member))} tokens (${num(totals.member)} B), orchestrator ~${num(tokens(totals.orchestrator))} tokens (${num(totals.orchestrator)} B)`);
  console.log('  = plugin tools + system prompt + Paseo tools still on. Per-provider form differs only by name length; see rows above.');
}
