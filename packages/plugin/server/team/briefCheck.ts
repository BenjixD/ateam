// The loose check that a brief belongs to this team: the text the orchestrator adds to a member's brief must share at least one
// meaningful word with the project or the team. It catches a brief meant for something else (a prompt sent to the wrong session),
// not a weak brief; `launch_member`'s `unrelated: true` overrides it once the user confirmed.
import { projectText, type Team } from '../projects';

/** Words too common in any instruction to say what it is about. Only words of 4 or more letters are compared at all. */
const COMMON = new Set([
  'about', 'above', 'after', 'again', 'also', 'any', 'because', 'been', 'before', 'being', 'below', 'between', 'both', 'but', 'can',
  'could', 'does', 'doing', 'done', 'down', 'during', 'each', 'else', 'even', 'every', 'first', 'from', 'further', 'have', 'having',
  'here', 'into', 'its', 'itself', 'just', 'last', 'like', 'make', 'many', 'more', 'most', 'much', 'must', 'need', 'needs', 'next',
  'only', 'other', 'once', 'onto', 'over', 'please', 'same', 'should', 'some', 'such', 'sure', 'than', 'that', 'their', 'them',
  'then', 'there', 'these', 'they', 'thing', 'things', 'this', 'those', 'through', 'under', 'until', 'upon', 'very', 'want', 'were',
  'what', 'when', 'where', 'which', 'while', 'will', 'with', 'within', 'without', 'would', 'your', 'yours', 'yourself', 'know',
  'look', 'take', 'give', 'keep', 'tell', 'well', 'good', 'work', 'task', 'tasks', 'thanks', 'thank', 'hello', 'okay', 'start',
]);

/** The meaningful words of a text: lower case, 4 or more letters or digits, not a common word, `-s` dropped. */
export function keywords(text: string): Set<string> {
  const out = new Set<string>();
  for (const raw of text.toLowerCase().split(/[^a-z0-9]+/)) {
    if (raw.length < 4 || COMMON.has(raw) || /^\d+$/.test(raw)) continue;
    out.add(raw.length > 4 && raw.endsWith('s') && !raw.endsWith('ss') ? raw.slice(0, -1) : raw);
  }
  return out;
}

/** What a brief is compared with: the project, the user's request, the team's name and rules, and every member's id, role and context. */
export function teamText(team: Team, request?: string): string {
  const charter = team.charter;
  return [
    projectText(team.project),
    request,
    team.name,
    team.description,
    charter?.template,
    charter?.rules,
    charter?.repo,
    ...(charter?.members ?? []).flatMap(m => [m.label, m.role, m.context, m.repo]),
  ].filter(Boolean).join('\n');
}

export type BriefCheck = { related: true; shared: string[] } | { related: false; reason: string };

/** Whether `brief` shares a meaningful word with `reference`. A brief with no meaningful word of its own passes: nothing to judge. */
export function checkBrief(brief: string, reference: string): BriefCheck {
  const own = keywords(brief);
  if (own.size === 0) return { related: true, shared: [] };
  const known = keywords(reference);
  const shared = [...own].filter(word => known.has(word));
  if (shared.length) return { related: true, shared };
  return { related: false, reason: `it shares no word with the project or the team (it is about: ${[...own].slice(0, 8).join(', ')})` };
}
