// The firewall between pstack's text and ours: what the text in packages/plugin/pack/ may not tell a member to do. Each class guards one of the
// decisions D1 to D9 in docs/upstream/pstack/UPSTREAM.md. Used by packages/plugin/test/pack/conformance.test.ts (and, later, by a script that sorts upstream changes).
// The patterns look for directives, not words: a match is allowed when a negation comes before it in the same sentence ("a sub-agent never runs
// tests"), unless the pattern is itself a prohibition upstream wrote ("never ask"), which can only be banned whole.
import { createHash } from 'node:crypto';

const NEGATION = /\b(never|do not|don't|must not|cannot|can't|no|not|nothing)\b/i;
// For a rule that guards the flat team (C3: one orchestrator; a member may use sub-agents): a negation counts only when it sits right before the
// directive in the same clause ("never start a nested orchestrator"), not when it is somewhere earlier ("do not wait, then start a sub-team").
const NEAR_NEGATION = /\b(never|do not|don't|must not|cannot|can't|no|not|nothing)\b[^.,;:\n]{0,30}$/i;
const CLAUSE_BREAK = /[,;:]|\b(but|and|then|so|instead)\b/i;

/** @type {Array<{ cls: string, decision: string, negatable: boolean, pattern: RegExp }>} */
export const RULES = [
  { cls: 'spawn', decision: 'D1', negatable: true, pattern: /\b(spawn\w*|launch\w*|start\w*|fan[- ]?out|delegat\w*)\b[^.\n]{0,40}\b(worker|agent|runner|adversar\w*|sub-?agent|member)s?\b/i },
  // The team is one orchestrator and its members (C3): nothing in the pack tells a member to be, start or form another orchestrator, team or sub-team.
  // A sub-agent of a member stays allowed (the spawn rules above are about members and Paseo agents).
  { cls: 'nest', decision: 'D1', negatable: 'near', pattern: /\b(nested|sub-?|child|inner|second|own|another|new)[- ]?(orchestrators?|sub-?teams?|teams?\b(?!'s))/i },
  { cls: 'nest', decision: 'D1', negatable: 'near', pattern: /\b(spawn\w*|launch\w*|start\w*|creat\w*|form\w*|set(ting)? up|run\w*|build\w*|assembl\w*|appoint\w*|hand\w* (it )?(off|over)|assign\w*)\b[^.\n]{0,40}\b(orchestrators?|sub-?teams?|(a|an|your|the|another|new) (new |own |separate )?team\b(?!'s)|team (lead|of (workers|agents|members)))/i },
  { cls: 'nest', decision: 'D1', negatable: 'near', pattern: /\b(act\w*|serve\w*|work\w*|operate\w*|becom\w*|be)\b( as| the| an?)?[^.\n]{0,12}\b(orchestrators?|team lead|lead orchestrator)\b/i },
  { cls: 'nest', decision: 'D1', negatable: 'near', pattern: /\borchestrat(e|es|ed|ing)\b[^.\n]{0,40}\b(workers?|agents?|members?|team|sub-?tasks?|work packages?)\b/i },
  { cls: 'spawn', decision: 'D1', negatable: true, pattern: /\b(arena|swarm|interrogate)\b/i },
  { cls: 'spawn', decision: 'D1', negatable: true, pattern: /poteto-agent|\bTask tool\b|run_in_background|environment:\s*"cloud"/i },
  { cls: 'model', decision: 'D2/D3', negatable: true, pattern: /\b(claude-(opus|sonnet|haiku)[\w.-]*|gpt-[\w.-]+|gemini[\w.-]*|fable|grok[\w.-]*|deepseek[\w.-]*)/i },
  { cls: 'model', decision: 'D2/D3', negatable: true, pattern: /(?<!openrouter\/)\bopenai\//i },
  { cls: 'model', decision: 'D2/D3', negatable: true, pattern: /pstack-models|setup-pstack/i },
  { cls: 'model', decision: 'D2/D3', negatable: true, pattern: /reasoning level|\bxhigh\b/i },
  { cls: 'model', decision: 'D2/D3', negatable: true, pattern: /\b(pick|choose|select|set)\w*\b[^.\n]{0,20}\bmodels?\b/i },
  { cls: 'ask', decision: 'D4', negatable: false, pattern: /\bnever (call|ask)\b|without asking|shows? a person a question|never block on the human|just do it|any mcp tool|\b(don't|do not) (stop|pause) for\b/i },
  { cls: 'post', decision: 'D5', negatable: true, pattern: /\b(slack|jira|confluence)\b|team chat|ticket updates?|\bgh (pr|issue) (comment|review|create)|\bgh api\b/i },
  { cls: 'gate', decision: 'D6', negatable: false, pattern: /\bno (extra |additional )?(review )?round\b|review rounds? above|above the bar|whole bar/i },
  { cls: 'test', decision: 'D7', negatable: true, pattern: /\bvitest\b|\bnpm (run )?test\b|\byarn test\b|\bpnpm test\b|\bnohup\b/i },
  { cls: 'test', decision: 'D7', negatable: true, pattern: /verify (each|every) (worker|runner|agent)|re-?run (each|every)|run the (full|whole) (suite|check)/i },
  { cls: 'impl', decision: 'D8', negatable: true, pattern: /stack(ed)? (follow-ups|prs?)\b|\/deslop|no-comments|in your own words|\borigin pr\b|\breply:|name each principle|\/loop|cursor-team-kit|~\/\.cursor|\.cursor\//i },
  { cls: 'impl', decision: 'D8', negatable: true, pattern: /\bhotfix\w*|\bcdp\b|live code|without reload\w*|inject\w* instrumentation/i },
  { cls: 'mode', decision: 'D9', negatable: true, pattern: /\bhooks?\b|re-?inject|keep going|going to bed|autonomous/i },
];

export const DECISIONS = ['D1', 'D2', 'D3', 'D4', 'D5', 'D6', 'D7', 'D8', 'D9'];

/** The decisions a rule guards ("D2/D3" is two). */
export const decisionsOf = rule => rule.decision.split('/');

export const sentenceHash = sentence => createHash('sha256').update(sentence.trim()).digest('hex');

/** The sentences of a text: split at line ends and after . ! ? ; : (a bullet is a sentence at least). */
export const sentencesOf = text => text.split(/\n+|(?<=[.!?;:])\s+/).map(s => s.trim()).filter(Boolean);

/** The directive at `at` is negated by a word right before it, in the same clause. */
function negatedNear(sentence, at) {
  const before = sentence.slice(0, at);
  const hit = NEAR_NEGATION.exec(before);
  return hit !== null && !CLAUSE_BREAK.test(before.slice(hit.index + hit[0].search(/\s/)));
}

/**
 * The directives in `text` that our rules forbid: `{ cls, decision, sentence, match }` each. A sentence listed in `allow` (its sha256) is skipped.
 */
export function scan(text, allow = new Set()) {
  const found = [];
  for (const sentence of sentencesOf(text)) {
    if (allow.has(sentenceHash(sentence))) continue;
    for (const rule of RULES) {
      const hit = rule.pattern.exec(sentence);
      if (!hit) continue;
      if (rule.negatable === 'near' ? negatedNear(sentence, hit.index) : rule.negatable && NEGATION.test(sentence.slice(0, hit.index))) continue;
      found.push({ cls: rule.cls, decision: rule.decision, sentence, match: hit[0] });
    }
  }
  return found;
}
