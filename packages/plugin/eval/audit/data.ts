// Reads what a team left behind for the audit and the tally: its folder (team.json, PROJECT.md, HISTORY.md, tasks, reports) and an
// agent's timeline (`paseo logs --json`, or a file). The only module of the audit that touches files or runs a command.
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { agentTeamsHome, projectDir, teamsDir } from '../../server/shared/paths';
import { PR_URL, type TaskLite, type TimelineLike } from './audit';

export interface TeamData {
  dir: string;
  teamId: string;
  /** The project context from team.json (the spec sections live in it). */
  context: string;
  projectMd: string;
  history: string;
  tasks: TaskLite[];
  reports: Array<{ file: string; taskNumber: number; label: string; text: string }>;
}

const read = (path: string): string => (existsSync(path) ? readFileSync(path, 'utf8') : '');
const readJson = (path: string): any => { try { return JSON.parse(read(path)); } catch { return undefined; } };

/** A team's folder: a path, or an id under `~/.agent-teams/teams`. */
export function teamFolder(idOrPath: string): string {
  const direct = resolve(idOrPath);
  if (existsSync(join(direct, 'team.json'))) return direct;
  const named = join(teamsDir(), idOrPath);
  if (existsSync(join(named, 'team.json'))) return named;
  throw new Error(`No team folder for "${idOrPath}" (looked for ${direct}/team.json and ${named}/team.json; AGENT_TEAMS_HOME is ${agentTeamsHome()}).`);
}

const TEAM_EXTENSION = 'https://github.com/BenjixD/agent-teams/a2a/extensions/team/v1';

/** Every `text` string in a task, history first, so that the first PR named is the one the task was sent for. */
function textsOf(node: unknown, out: string[] = []): string[] {
  if (typeof node === 'string') return out;
  if (Array.isArray(node)) { for (const entry of node) textsOf(entry, out); return out; }
  if (node && typeof node === 'object') for (const [key, value] of Object.entries(node)) { if (key === 'text' && typeof value === 'string') out.push(value); else textsOf(value, out); }
  return out;
}

export function taskOf(raw: any): TaskLite | undefined {
  const id = typeof raw?.id === 'string' ? raw.id : undefined;
  if (!id) return undefined;
  const meta = raw.metadata?.[TEAM_EXTENSION] ?? {};
  const text = [...textsOf(raw.history), ...textsOf(raw.status), ...textsOf(raw.artifacts)].join('\n');
  return {
    id, number: Number(id.replace(/\D/g, '')) || 0,
    ...(meta.from ? { from: String(meta.from) } : {}), ...(meta.to ? { to: String(meta.to) } : {}),
    ...(raw.status?.state ? { state: String(raw.status.state).replace(/^TASK_STATE_/, '').toLowerCase() } : {}),
    text, ...(Array.isArray(raw.history) ? { sent: textsOf(raw.history.filter((entry: any) => entry?.role === 'ROLE_USER')).join('\n') } : {}), prs: [...new Set(text.match(PR_URL) ?? [])],
  };
}

export function loadTeam(idOrPath: string): TeamData {
  const dir = teamFolder(idOrPath);
  const team = readJson(join(dir, 'team.json')) ?? {};
  const teamId = String(team.id ?? basename(dir));
  const tasksDir = join(dir, 'tasks');
  const tasks = existsSync(tasksDir)
    ? readdirSync(tasksDir).filter(file => /^T-\d+\.json$/.test(file)).map(file => taskOf(readJson(join(tasksDir, file)))).filter((task): task is TaskLite => task !== undefined).sort((a, b) => a.number - b.number)
    : [];
  const reportsDir = join(dir, 'reports');
  const reports = existsSync(reportsDir)
    ? readdirSync(reportsDir).map(file => ({ file, match: file.match(/^T-(\d+)-(.+)\.md$/) })).filter(entry => entry.match).map(entry => ({ file: entry.file, taskNumber: Number(entry.match![1]), label: entry.match![2]!, text: read(join(reportsDir, entry.file)) }))
    : [];
  const histories = [join(dir, 'HISTORY.md'), join(String(team.directory ?? projectDir(teamId)), 'HISTORY.md')].filter((path, i, all) => all.indexOf(path) === i);
  return {
    dir, teamId, context: String(team.project?.context ?? ''), projectMd: read(join(dir, 'PROJECT.md')),
    history: histories.map(read).filter(Boolean).join('\n'), tasks, reports,
  };
}

/** An agent's timeline from a file (a JSON array, `{ "items": [...] }`, or one JSON item per line) or from `paseo logs <agent> --json`. */
export function loadTimeline(source: string): TimelineLike[] {
  const text = existsSync(source) ? read(source) : execFileSync('paseo', ['logs', source, '--json', '--tail', '100000'], { encoding: 'utf8', maxBuffer: 512 * 1024 * 1024 });
  const whole = (() => { try { return JSON.parse(text); } catch { return undefined; } })();
  if (Array.isArray(whole)) return whole;
  if (Array.isArray(whole?.items)) return whole.items;
  return text.split('\n').filter(line => line.trim().startsWith('{')).map(line => { try { return JSON.parse(line); } catch { return undefined; } }).filter(Boolean);
}
