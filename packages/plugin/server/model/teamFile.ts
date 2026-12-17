// Renders a team's TEAM.md (who is on the team, the charter, how everyone works); pure, no file access.
// Trimmed from iterm-mcp's: agent cards, the shared context message, the A2A section and the task rules belong to
// phase 3 (task tools, `protocol/`), and the roster identifies members by Paseo agent instead of by pane.
import { ORCHESTRATOR_LABEL } from '../shared';
import { charterMemberOf, describeLinks, describeRetire, renderCharter, retireOf } from './charterView';
import type { Charter, RosterMember, Team } from './types';

const cell = (v?: string) => (v ?? '').replace(/\|/g, '\\|').replace(/\s*\n\s*/g, ' ') || '—';

const ORCHESTRATOR_ROLE = 'Plans the work, assigns tasks, answers questions and coordinates the team';

/** The rule for every worker, in the team file and at the end of a default brief. */
export const WORKERS_DONT_ORCHESTRATE = 'You do your task. You don\'t hand work to other agents; if you need something from another member, tell the orchestrator.';

/** A roster row; with a charter the row also has the member's model and state. */
function rosterRow(member: RosterMember, charter?: Charter): string {
  const planned = charterMemberOf(charter, member.label);
  const isOrchestrator = member.label === ORCHESTRATOR_LABEL;
  const team = charter
    ? ` ${cell(member.model ?? planned?.model)} | ${isOrchestrator ? 'active' : planned?.state ?? 'active'} | ${isOrchestrator ? '—' : describeRetire(retireOf(charter, member.label, member.roleKind))} | ${isOrchestrator ? '—' : describeLinks(charter, member.label)} |`
    : ` ${cell(member.model)} |`;
  return `| ${cell(member.label)} | ${cell(member.role ?? planned?.role ?? (isOrchestrator ? ORCHESTRATOR_ROLE : undefined))} |${team} ${cell(member.provider)} | ${cell(`${member.serverId}/${member.agentId}`)} | ${cell(member.paneSessionId)} |`;
}

/** Charter members with no agent on the team: not started yet, or retired. */
function unseatedRows(team: Team): string[] {
  const seated = new Set(team.members.map(member => member.label));
  const charter = team.charter;
  return (charter?.members ?? []).filter(member => !seated.has(member.label)).map(member =>
    `| ${cell(member.label)} | ${cell(member.role)} | ${cell(member.model)} | ${member.state} | ${describeRetire(retireOf(charter!, member.label))} | ${describeLinks(charter!, member.label)} | ${cell(member.provider)} | ${member.serverId && member.agentId ? cell(`${member.serverId}/${member.agentId}`) : '—'} | — |`);
}

/** Who runs on another host, who works in their own worktree, and who retired (and can be resumed): what the roster table has no column for. */
function workspaceLines(team: Team): string[] {
  const lines = [
    ...team.members.filter(m => m.serverId !== team.serverId).map(m => `- ${m.label}: runs on the host ${m.host ?? m.serverId}${m.cwd ? ` in ${m.cwd}` : ''}, not on this machine: no pane, no worktree, and it does not read this file`),
    ...team.members.filter(m => m.worktree).map(m => `- ${m.label}: worktree ${m.worktree!.path}, branch ${m.worktree!.branch}`),
    ...(team.charter?.members ?? []).filter(m => m.state === 'retired').map(m => {
      const resume = m.resume;
      return `- ${m.label}: retired${resume ? ` ${resume.retiredAt.slice(0, 16).replace('T', ' ')}` : ''}${resume?.summary ? `: ${resume.summary}` : ''}${resume?.branch ? ` (branch ${resume.branch})` : ''}; the orchestrator can resume it`;
    }),
  ];
  return lines.length ? ['## Worktrees and retired members', '', ...lines, ''] : [];
}

const CODE_CHANGES = '- Code changes: read what you\'ll change first, work on a branch `<team id>/<your label>`, commit in small steps, test what you change, and don\'t push or open a PR unless the user asks. Read-only tasks (plan, review, research): no branch or commit.';

const CODE_CHANGES_IN_TEAM = '- Code changes: read what you\'ll change first, commit in small steps, test what you change. If you have a worktree you are already on its branch: stay in it; otherwise work on a branch `<team id>/<your label>`. Push your branch and open a PR before you report done. Read-only tasks (plan, review, research): no branch or commit.';

const howEveryoneWorks = (charter?: Charter) => [
  '## How everyone works',
  '',
  '- The user watches your session and may type to you any time; their instructions come first.',
  '- Stay within your task and the places your brief names; don\'t edit what other members own (see the roster).',
  charter ? CODE_CHANGES_IN_TEAM : CODE_CHANGES,
  '- Revising your output on new evidence is expected; say briefly what changed.',
  '- Never print secrets: don\'t `cat` or dump credential files (`.npmrc`, `.yarnrc.yml`, `.env`, `~/.aws/*`, kubeconfigs, `~/.config/gh/hosts.yml`) or token values. Grep for the one non-secret key you need, or check a value is set without printing it.',
  '- Keep replies short; don\'t repeat your brief or paste long logs, point to files.',
  '',
];

function peerRules(charter?: Charter): string {
  if (!charter) return 'If you need something from another member, tell the orchestrator.';
  return `${WORKERS_DONT_ORCHESTRATE} The roster's "Talks to" column is who you may message directly (a reviewer and what it checks, pairs the team declared); anyone else, go through the orchestrator.`;
}

/** The shared team file every member can read: who is on the team, the charter, and how everyone works. */
export function renderTeamFile(team: Team, path: string): string {
  const charter = team.charter;
  const rows = [...team.members.map(member => rosterRow(member, charter)), ...unseatedRows(team)];
  return [
    `# ${team.name} — team`,
    '',
    `Shared by everyone on the team and kept up to date automatically (${path}). Re-read it for context or to see who owns what.`,
    '',
    `- Team id: ${team.id}`,
    `- Working directory: ${team.directory}`,
    ...(team.description ? [`- About: ${team.description}`] : []),
    '',
    ...(charter ? renderCharter(charter) : []),
    '## Team',
    '',
    ...(charter
      ? ['| Member | Role | Model | State | When done | Talks to | Provider | Agent (server/id) | Pane |', '| --- | --- | --- | --- | --- | --- | --- | --- | --- |']
      : ['| Member | Role | Model | Provider | Agent (server/id) | Pane |', '| --- | --- | --- | --- | --- | --- |']),
    ...rows,
    '',
    ...workspaceLines(team),
    peerRules(charter),
    '',
    ...howEveryoneWorks(charter),
  ].join('\n');
}
