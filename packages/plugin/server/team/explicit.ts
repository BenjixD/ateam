// An explicit request as approval: the user's own message names the team and asks for it, so no proposal and no second "yes" is needed.
//
// Everything here is checkable in code, because `approve_team` is the gate on spending (members, models, worktrees) and a model's
// "the user already agreed" is not evidence. The message is read from the Paseo timeline by the plugin (never passed in by the model);
// the check fails closed, and any doubt falls back to the proposal and the user's yes. It stops an accidental or stale approval, not a
// model that can write user messages through a second client; no variant of the old "yes" check does either.
import { DEFAULT_EXTERNAL_TOOLS } from '../model';
import type { Change } from '../teams/amend';
import type { Template, TemplateMember } from '../teams/format';

/** The longest message that can be an approval: a pasted tool result or document cannot carry one. */
const MAX_LENGTH = 4000;

export type Explicit = { ok: true } | { ok: false; reason: string };

const fail = (reason: string): Explicit => ({ ok: false, reason });

/** Harness and plugin text that arrives as a user message and is not the user's. */
const NOT_THE_USER = /^\s*(?:<background-result|<system-update|\[task\b|\[team\b|\[permission\b|\[agent-teams\])/i;
const QUESTION_START = /^\s*(?:what|which|how|why|when|where|who|can|could|would|should|is|are|do|does|did|compare|explain|show|list|tell|describe|help)\b/i;
const NO_START = /^\s*(?:no|nope|nah|don'?t|do not|stop|wait|hold on|cancel|not yet)\b/i;
const NEGATION = /\b(?:not|no|never|without|instead of|rather than|except|skip|drop|don'?t|do not|isn'?t)\b[^.\n]{0,30}$/i;
const GO_AHEAD = /\b(?:start|launch|spin(?:\s|-)?up|bring(?:\s+(?:it|them))?\s+(?:up|in)|use|create|set\s*up|kick\s*off|add|run|get\s+(?:me|us)|give\s+(?:me|us)|i\s+(?:want|need)|we\s+(?:want|need)|go\s+ahead|do\s+it|yes|ok|okay|please)\b/i;

const NUMBER_WORDS: Record<string, number> = { a: 1, an: 1, one: 1, single: 1, two: 2, both: 2, pair: 2, three: 3, four: 4, five: 5, six: 6 };

/** The plural and singular of a role word match the same way ("reviewer" and "reviewers"). */
const wordPattern = (word: string) => new RegExp(`\\b${word.replace(/[^a-z0-9]/gi, '').replace(/s$/i, '')}s?\\b`, 'i');

/** How many of `word` the message asks for: the number just before it (up to two words earlier), else one; a bare plural allows two. */
function quantityOf(text: string, word: string): number {
  const base = word.replace(/[^a-z0-9]/gi, '').replace(/s$/i, '');
  const match = new RegExp(`(?:\\b(\\d+|${Object.keys(NUMBER_WORDS).join('|')})\\b\\s+(?:[\\w-]+\\s+)?)?\\b${base}(s?)\\b`, 'i').exec(text);
  if (!match) return 0;
  const given = match[1] ? (/^\d+$/.test(match[1]) ? Number(match[1]) : NUMBER_WORDS[match[1].toLowerCase()]) : undefined;
  return given ?? (match[2] ? 2 : 1);
}

const normalise = (value: string) => value.toLowerCase().replace(/[_]/g, '-');

/** The tokens of a model id's last path segment that name its family (`gpt`, `sonnet`), not the maker or a version. */
function familyTokens(model: string): string[] {
  const last = normalise(model.split('/').pop() ?? model);
  return last.split(/[-.\s]+/).filter(token => /^[a-z][a-z0-9]{2,}$/.test(token) && !['claude', 'preview', 'latest', 'instruct', 'chat', 'free', 'turbo'].includes(token));
}

/** A version written next to `family` in the message ("gpt 5.6", "sonnet-4.6"), if any. */
function versionAfter(text: string, family: string): string | undefined {
  return new RegExp(`\\b${family}[\\s-]*v?(\\d+(?:[.\\-]\\d+)?)`, 'i').exec(text)?.[1]?.replace('-', '.');
}

/** Whether the model the draft names is one the message names: its family, the version written next to it, and a routing provider such as openrouter. */
function modelNamed(text: string, model: string): string | undefined {
  const lower = text.toLowerCase();
  const families = familyTokens(model);
  const family = families.find(token => new RegExp(`\\b${token}`, 'i').test(lower));
  if (!family) return `the model "${model}" is not one the message names`;
  const version = versionAfter(text, family);
  const id = normalise(model).replace(/-/g, '.');
  if (version && !new RegExp(`(?:^|[^0-9])${version.replace('.', '\\.')}(?:[^0-9]|$)`).test(id)) return `the message says ${family} ${version}, but the model is "${model}"`;
  const provider = model.includes('/') ? normalise(model.split('/')[0]) : undefined;
  if (provider && !['anthropic', 'openai', 'google', 'opencode'].includes(provider) && !lower.includes(provider)) return `the model "${model}" goes through ${provider}, which the message does not name`;
  return undefined;
}

export interface ExplicitSpec {
  /** The template `approve_team` was called with and the names of every template that can be named. */
  template: Template;
  templateNames: readonly string[];
  /** Approved by name from the templates folder, unchanged (Tier 1), or a draft of the orchestrator's (Tier 2). */
  byName: boolean;
}

/** The checks both tiers share: the message is the user's, says go, is not a question and is not a "no". */
function userAsked(text: string, goAhead: RegExp = GO_AHEAD, polite?: RegExp): Explicit {
  if (text.length > MAX_LENGTH) return fail('the message is too long to be a request');
  if (NOT_THE_USER.test(text)) return fail('the message is not the user\'s own');
  if (NO_START.test(text)) return fail('the message starts with a no');
  // "Can we add more coders?" is a request in the form of a question; "what if we add...?" and "should we...?" are not.
  const request = polite !== undefined && polite.test(text) && (text.match(/\?/g) ?? []).length <= 1;
  if (!request && (QUESTION_START.test(text) || text.includes('?'))) return fail('the message is a question, not a request');
  if (!goAhead.test(text)) return fail('the message does not ask for the team to be started');
  return { ok: true };
}

/** Tier 1: exactly one template is named, it is the one approved, and nothing near the name takes it back. */
function namedTemplate(text: string, spec: ExplicitSpec): Explicit {
  const mentioned = spec.templateNames.filter(name => new RegExp(`(?<![\\w-])${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w-])`, 'i').test(text));
  if (mentioned.length !== 1 || mentioned[0] !== spec.template.name) return fail(mentioned.length ? `the message names ${mentioned.join(', ')}, not only ${spec.template.name}` : `the message does not name the template ${spec.template.name}`);
  const at = text.search(new RegExp(`(?<![\\w-])${mentioned[0].replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w-])`, 'i'));
  if (NEGATION.test(text.slice(0, at))) return fail(`the message puts a negation before ${mentioned[0]}`);
  return { ok: true };
}

/** Tier 2: a draft whose roles, counts and models are all in the message, and that widens nothing the user did not ask for. */
function namedMembers(text: string, template: Template): Explicit {
  if (template.members.length === 0 || template.members.length > 6) return fail('the draft has no members, or more than 6');
  if (template.approval === 'autopilot' && !/autopilot|approve-all/i.test(text)) return fail('the draft sets approval to autopilot, which the message does not ask for');
  if (template.external === 'auto' || template.externalTools.some(tool => !DEFAULT_EXTERNAL_TOOLS.includes(tool)) || Object.keys(template.destinations).length) return fail('the draft lets members post outside the team, which a request cannot grant');
  const groups = new Map<string, TemplateMember[]>();
  // A section id's first word is its role (`reviewer-gpt` is a reviewer): that word, and how many of it, must be in the message.
  for (const member of template.members) {
    const role = member.group.split(/[-_]/)[0];
    groups.set(role, [...(groups.get(role) ?? []), member]);
  }
  for (const [group, members] of groups) {
    if (members.some(m => m.host)) return fail(`${group} runs on a connected host, which the message does not name`);
    if (!wordPattern(group).test(text)) return fail(`the message does not mention a ${group}`);
    const asked = quantityOf(text, group);
    if (members.length > asked) return fail(`the draft has ${members.length} ${group}s, the message asks for ${asked}`);
  }
  for (const member of template.members) {
    const problem = member.model ? modelNamed(text, member.model) : undefined;
    if (problem) return fail(`${member.label}: ${problem}`);
  }
  return { ok: true };
}

/** Whether `text`, the user's message, is an explicit request for exactly the team in `spec`. */
export function explicitRequest(text: string, spec: ExplicitSpec): Explicit {
  const asked = userAsked(text);
  if (!asked.ok) return asked;
  return spec.byName ? namedTemplate(text, spec) : namedMembers(text, spec.template);
}

const AMEND_VERB = /\b(?:add|bring|replace|swap|switch|change|remove|drop|get\s+rid\s+of|take\s+out|retire|dismiss|clean\s*-?\s*up|tidy|prune|use|start|launch|spin(?:\s|-)?up|restart|reload|upgrade|move|need|want|go\s+ahead|do\s+it|yes|ok|okay|please)\b/i;
const REMOVE_VERB = /\b(?:remove|drop|get\s+rid\s+of|take\s+out|retire|dismiss|delete|clean\s*-?\s*up|tidy|prune|no\s+longer\s+need)\b/i;
/** A request in the form of a question: "can we add more coders?", "could you drop the dead ones?". */
const POLITE_REQUEST = /^\s*(?:(?:hey|ok|okay|yes|so|and|also|please)[,\s]+)*(?:can|could|would|will)\s+(?:we|you|i)\s+(?:please\s+|also\s+|just\s+)*(?:add|bring|remove|drop|get\s+rid\s+of|take\s+out|retire|dismiss|clean\s*-?\s*up|tidy|prune|replace|swap|switch|spin(?:\s|-)?up|start|launch|upgrade|restart)\b/i;
/** The model families a message can name. Someone who names one of these has said which model they want. */
const FAMILIES = ['opus', 'sonnet', 'haiku', 'gpt', 'codex', 'gemini', 'grok', 'kimi', 'qwen', 'deepseek', 'llama', 'mistral'];
const SWAP_VERB = /\b(?:replace|swap|switch|change|use|move|upgrade|restart|reload|instead)\b/i;
const MAX_IMPLIED_CHANGES = 8;

/** The first word of a member id or role kind: what the user calls it (`reviewer-gpt` is a "reviewer"). */
export const roleWord = (id: string) => id.split(/[-_]/)[0];

/**
 * A model the user did not name is the orchestrator's choice (the allowed list still holds: `membersRefusal`). One the user named is
 * theirs: a family or version in the message that the model is not (`opus` asked, a gpt chosen) is a refusal.
 */
function modelContradicted(text: string, model: string): string | undefined {
  const lower = text.toLowerCase();
  const id = normalise(model);
  const asked = FAMILIES.filter(family => new RegExp(`\\b${family}`, 'i').test(lower));
  if (asked.length && !asked.some(family => id.includes(family))) return `the message asks for ${asked.join(' or ')}, but the model is "${model}"`;
  const named = modelNamed(text, model);
  return named?.startsWith('the message says') ? named : undefined;
}

/** What `explicitAmendment` knows about the roster, beyond the kinds. */
export interface AmendContext {
  /** Charter members with no agent on the team now (never started, or retired): removing one touches nothing that runs. */
  idle?: ReadonlySet<string>;
  /** Members that have run: moving one to another model is the user's call, so the message must name the model. */
  ran?: ReadonlySet<string>;
  /** Members already added on the strength of this same message, by role: a yes or a request covers a role's members once, however many calls carry them. */
  priorAdds?: ReadonlyMap<string, number>;
  /** The text offered is a follow-up the orchestrator recorded: a member is removed or swapped only when it is what the follow-up acts on, not one it merely mentions ("after coder finishes"). */
  recorded?: boolean;
}

/**
 * An explicit request for exactly these changes to the approved team: the message asks for them (add, remove, swap), names each member
 * (its id, or its role and how many) and takes nothing back. A model it does not name is the orchestrator's choice (the allowed list
 * still holds), except that a member that has run is moved only to a model the message names. A member with no agent on the team
 * (`context.idle`) is removed on "clean up" alone, with no name: nothing that runs is touched. `known`: the ids and kinds of the members now on
 * the charter. A change a request cannot carry (a new member on a host, anything with the team's approval or outside posting) is not
 * a field of an amendment at all.
 */
const escapeRe = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** A member id as the user writes it: not a piece of another id (`coder` in `coder-2` is not the member `coder`). */
const idPattern = (id: string) => new RegExp(`(?<![\\w-])${escapeRe(id)}(?![\\w-])`, 'i');
/** A role word on its own ("the reviewers"), not the start of an id ("reviewer-claude"). */
const roleStanding = (word: string) => new RegExp(`(?<![\\w-])${escapeRe(word.replace(/s$/i, ''))}s?(?![\\w-])`, 'i');
/** The sentences of a message: what a verb and the thing it acts on have to share. */
const sentencesOf = (text: string): string[] => text.split(/[!?;\n]+|\.(?=\s|$)/).map(part => part.trim()).filter(Boolean);
/** Members that are not running, said as a class: "remove the members which aren't running anymore", "clean up the dead ones". */
const NOT_RUNNING = /(?:\b(?:are|is)\s*n'?t|\b(?:are|is)\s+not|\bno\s+longer|\bnot)\s+(?:running|active|working|alive|in\s+use|needed|used)\b|\b(?:dead|retired|finished|stopped|inactive|idle|unused|closed|gone|archived)\b/i;
const GENERIC_NOUN = /\b(?:members?|agents?|workers?|ones|everyone|anyone|those|them|these|helpers?)\b/i;
/** The roles a message can name as a class, with the words for each (a member's role is its charter kind, or the first word of its id). */
const ROLE_NOUNS: ReadonlyArray<readonly [string, RegExp]> = [
  ['developer', /(?<![\w-])(?:coders?|developers?|devs?|engineers?)(?![\w-])/gi],
  ['reviewer', /(?<![\w-])reviewers?(?![\w-])/gi],
  ['communicator', /(?<![\w-])communicators?(?![\w-])/gi],
  ['research', /(?<![\w-])research(?:ers?)?(?![\w-])/gi],
  ['watcher', /(?<![\w-])watchers?(?![\w-])/gi],
];
const ROLE_OF_WORD: Record<string, string> = { coder: 'developer', developer: 'developer', dev: 'developer', engineer: 'developer', reviewer: 'reviewer', communicator: 'communicator', researcher: 'research', research: 'research', watcher: 'watcher' };
/** What the user takes out of a clean-up: "except the reviewer", "keep the communicator", "leave coder-2". */
const EXCEPTION = new RegExp(String.raw`\b(?:except(?:\s+for)?|but(?:\s+not)?|not(?!\s+(?:running|active|working|alive|in\s+use|needed|used)\b)|other\s+than|apart\s+from|besides|excluding|minus|skip|spare|with\s+the\s+exception\s+of|leave|keep|don'?t\s+(?:remove|touch|drop|retire)|do\s+not\s+(?:remove|touch|drop|retire))\b((?:(?:(?<=(?:not|n't|never)\s+)|(?!\b(?:remove|drop|retire|dismiss|delete|clean|tidy|prune|add|bring|replace|swap|start|launch)\b))[^.!?;\n]){0,60})`, 'gi');
/** "coder-1 stays", "the reviewers should remain": the members said to stay are the words just before the verb, since the last "and", "but" or comma. */
const STAYS = new RegExp(String.raw`([^.!?;\n]{0,50}?)\b(?:(?:should|must|will|can|to)\s+)?(?:stay|stays|remain|remains|be\s+kept|be\s+left)\b`, 'gi');
/** What the user takes out of a clean-up or a removal, as the spans of words naming who: "except the reviewer", "but not coder-1", "all but coder-1", "coder-1 stays". */
const exclusionsOf = (text: string): string[] => {
  const spans = [...text.matchAll(EXCEPTION)].map(m => m[1]!);
  for (const m of text.matchAll(STAYS)) spans.push(m[1]!.split(/\b(?:and|but|then|while)\b|,|\b(?:remove|drop|retire|dismiss|delete|clean|tidy|prune|add|replace|swap)\b/i).pop()!);
  return spans;
};

const rolesIn = (text: string): Set<string> => new Set(ROLE_NOUNS.filter(([, pattern]) => { pattern.lastIndex = 0; return pattern.test(text); }).map(([role]) => role));
/** The roles a member has: its charter kind, and what its id calls it (`reviewer-claude-fourth`, `coder-extra`). */
const rolesOfMember = (id: string, kind: string | undefined): Set<string> => new Set([kind, ROLE_OF_WORD[roleWord(id).toLowerCase()]].filter((role): role is string => role !== undefined));

/**
 * A clean-up of members that do not run, as the user scoped it: "remove the members which aren't running" (any member), "remove the
 * unused coders" (coders only), with whatever they take out ("except the reviewer"). Undefined when the message asks for none, or takes it back.
 */
export interface CleanupScope { any: boolean; roles: Set<string>; except: { roles: Set<string>; text: string } }
export function cleanupScope(text: string): CleanupScope | undefined {
  const scope: CleanupScope = { any: false, roles: new Set(), except: { roles: new Set(), text: '' } };
  let found = false;
  for (const sentence of sentencesOf(text)) {
    const verb = REMOVE_VERB.exec(sentence);
    if (!verb || NEGATION.test(sentence.slice(Math.max(0, verb.index - 40), verb.index))) continue;
    // The class is what the verb acts on: up to another action ("and add a reviewer"), not past it.
    let after = sentence.slice(verb.index + verb[0].length, verb.index + verb[0].length + 100);
    const other = /\b(?:add|bring|spin|start|launch|create|replace|swap|use|set\s*up|then|but|except|other\s+than|apart\s+from|besides|excluding|leave|keep)\b/i.exec(after);
    if (other) after = after.slice(0, other.index);
    const roles = rolesIn(after);
    const generic = GENERIC_NOUN.test(after);
    if ((roles.size === 0 && !generic) || !NOT_RUNNING.test(after)) continue;
    found = true;
    if (generic) scope.any = true;
    roles.forEach(role => scope.roles.add(role));
  }
  if (!found) return undefined;
  for (const span of exclusionsOf(text)) {
    scope.except.text += ` ${span}`;
    rolesIn(span).forEach(role => scope.except.roles.add(role));
  }
  return scope;
}

/** Whether the user took this member out of a removal or a replacement, by its id or by its role: "except coder-2", "keep the reviewers". An id counts exactly as a role word does. */
export function takenOut(text: string, id: string, kind: string | undefined): boolean {
  const roles = rolesOfMember(id, kind);
  for (const span of exclusionsOf(text)) {
    if (idPattern(id).test(span)) return true;
    if ([...roles].some(role => rolesIn(span).has(role))) return true;
  }
  return false;
}

/** Whether the clean-up the user asked for reaches this member: in a role it named (or any member, when it named none), and not one it took out. */
export function cleanupCovers(scope: CleanupScope | undefined, id: string, kind: string | undefined): boolean {
  if (!scope) return false;
  const roles = rolesOfMember(id, kind);
  if ([...roles].some(role => scope.except.roles.has(role)) || idPattern(id).test(scope.except.text)) return false;
  return scope.any || [...roles].some(role => scope.roles.has(role));
}

/** `verb` is aimed at this member: its id in a sentence of its own with the verb, or the role as a class ("remove the reviewers"), when no id of that kind is named. */
function aimedAt(text: string, id: string, kind: string | undefined, verb: RegExp): boolean {
  const word = roleWord(id);
  return sentencesOf(text).some(sentence => {
    const match = verb.exec(sentence);
    if (!match || NEGATION.test(sentence.slice(Math.max(0, match.index - 40), match.index))) return false;
    if (idPattern(id).test(sentence)) return true;
    const after = sentence.slice(match.index + match[0].length, match.index + match[0].length + 40);
    // "remove the reviewers": the role is the object of the verb, with only a few small words before it, and no member of that role is named by id there
    return [word, kind].filter(Boolean).some(role => new RegExp(`^(?:\\s+(?:the|all|my|our|these|those|both|every|any|extra|other|old|dead|idle|stuck|unused)){0,3}\\s+${escapeRe(role!.replace(/s$/i, ''))}s?(?![\\w-])`, 'i').test(after));
  });
}

export function explicitAmendment(text: string, changes: readonly Change[], known: ReadonlyMap<string, string | undefined>, context: AmendContext = {}): Explicit {
  const asked = userAsked(text, AMEND_VERB, POLITE_REQUEST);
  if (!asked.ok) return asked;
  if (changes.length === 0 || changes.length > MAX_IMPLIED_CHANGES) return fail(`a request carries 1 to ${MAX_IMPLIED_CHANGES} changes`);
  const lower = text.toLowerCase();
  const adds = new Map<string, number>(context.priorAdds);
  const cleanup = cleanupScope(text);
  for (const change of changes) {
    const word = roleWord(change.id);
    if (change.op === 'remove' || change.op === 'replace') {
      // A removal or a replacement is the user's own, for this member: named, or in a class it belongs to. Asking for members to be added covers neither.
      if (takenOut(text, change.id, known.get(change.id))) return fail(`the message takes ${change.id} out of it`);
      const named = aimedAt(text, change.id, known.get(change.id), change.op === 'remove' ? REMOVE_VERB : SWAP_VERB);
      const dead = change.op === 'replace' && idPattern(change.id).test(text) && /\bdead|stuck|not\s+respond/.test(lower);
      const idleClass = change.op === 'remove' && context.idle?.has(change.id) === true && cleanupCovers(cleanup, change.id, known.get(change.id));
      if (!named && !dead && !idleClass) return fail(`the message does not ask to ${change.op} ${change.id}`);
      if (change.op === 'remove') continue;
    }
    const idMentioned = new RegExp(`(?<![\\w-])${change.id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w-])`, 'i').exec(text);
    const kindMentioned = !idMentioned && (wordPattern(word).exec(text) ?? (known.get(change.id) ? wordPattern(known.get(change.id)!).exec(text) : null));
    const mention = idMentioned ?? kindMentioned;
    if (!mention && change.op !== 'replace') return fail(`the message does not mention ${change.id}${change.op === 'add' ? ` or a ${word}` : ''}`);
    if (mention && NEGATION.test(text.slice(Math.max(0, mention.index - 40), mention.index))) return fail(`the message puts a negation before ${change.id}`);
    if (change.op === 'add') {
      adds.set(word, (adds.get(word) ?? 0) + 1);
      if (!idMentioned && adds.get(word)! > quantityOf(text, word)) return fail(`the change adds ${adds.get(word)} ${word}s, the message asks for ${quantityOf(text, word)}`);
    } else if (!SWAP_VERB.test(text) && !/\bdead|stuck|not\s+respond/.test(lower)) {
      return fail(`the message does not ask to ${change.op} ${change.id}`);
    }
    for (const model of [change.model].filter(Boolean) as string[]) {
      const strict = change.op !== 'add' && (context.ran === undefined || context.ran.has(change.id));
      const problem = strict ? modelNamed(text, model) : modelContradicted(text, model);
      if (problem) return fail(`${change.id}: ${problem}`);
    }
  }
  return { ok: true };
}

const OFFER_VERB = /(?<![\w-])(?:add(?:ing)?|bring(?:ing)?(?:\s+(?:in|on))?|spin(?:\s|-)?(?:ning\s+)?up|start(?:ing)?(?:\s+up)?|launch(?:ing)?|propos(?:e|ing)|suggest(?:ing)?|recommend(?:ing)?|offer(?:ing)?|get(?:ting)?)(?![\w-])/gi;
const OFFER_ID = /\b(?:add|bring|spin(?:\s|-)?up|start|launch|propose|suggest|recommend|offer)\b/i;
/** What stands between an offer's verb and the role it adds: a count or a kind of one ("a new Claude reviewer", "a pair of", "2"), never "the" (that is a member that exists). */
const OFFER_FILL = String.raw`(?:(?:a|an|one|two|three|four|five|\d+|another|more|extra|new|additional|second|third|\w+th|pair\s+of|couple\s+of|few|some|another\s+pair\s+of)\s+){0,3}(?:(?!the\b|this\b|that\b|those\b|these\b|my\b|your\b|our\b|its\b)[\w.-]+\s+)?`;
/**
 * Whether a sentence of the orchestrator's puts a new member of this role to the user: an offering verb that is not negated, and the role
 * as what it adds, within a few words after it. A role word elsewhere in the sentence ("the reviewer found a new bug", "more reviews are
 * not needed", "start the reviewer on PR #5") is not an offer.
 */
/** The verb is in the sentence and not negated ("I will not remove coder-2"). */
function affirmed(sentence: string, verb: RegExp): boolean {
  const match = new RegExp(verb.source, verb.flags.replace('g', '')).exec(sentence);
  return match !== null && !NEGATION.test(sentence.slice(Math.max(0, match.index - 40), match.index));
}
function offersRole(sentence: string, word: string): boolean {
  return offersObject(sentence, `${escapeRe(word.replace(/s$/i, ''))}s?(?![\\w-])`);
}
/** The same for one member by its exact id: a negated offer ("I will not add reviewer-x") or a mention that is not what the verb adds is no offer of it. */
function offersId(sentence: string, id: string): boolean {
  return offersObject(sentence, `${escapeRe(id)}(?![\\w-])`);
}
function offersObject(sentence: string, name: string): boolean {
  const object = new RegExp(`(?:^|,|&|\\b(?:and|plus|or)\\b)\\s*${OFFER_FILL}(?<![\\w-])${name}`, 'i');
  OFFER_VERB.lastIndex = 0;
  for (const verb of sentence.matchAll(OFFER_VERB)) {
    if (NEGATION.test(sentence.slice(Math.max(0, verb.index! - 40), verb.index!))) continue;
    if (object.test(sentence.slice(verb.index! + verb[0].length, verb.index! + verb[0].length + 100))) return true;
  }
  return false;
}

/**
 * Whether the orchestrator's messages `said` before the user's `reply` put exactly these changes to the user, or the reply itself asks for
 * the ones a yes cannot carry. Every change is matched on its own: an added member by its id or its role, in a sentence that offers to add
 * (and no more of a role than the offer says: "a pair of reviewers" is two); a removal or a replacement by its id in a sentence that says
 * so, or by the user's own words in `reply` (`explicitAmendment`: named, or a class such as "the members which aren't running"). A yes to
 * an offer to add members therefore never covers removing or replacing one.
 */
const TARGET_FILLER = new Set(['the', 'a', 'an', 'member', 'members', 'agent', 'agents', 'worker', 'workers', 'and', 'also', 'both', 'to', 'be', 'should', 'must', 'can', 'will', 'needs', 'need']);
const TARGET_STATE = new Set(['retired', 'old', 'dead', 'idle', 'stale', 'unused', 'stuck']);
const TARGET_END = new Set(['from', 'after', 'once', 'when', 'if', 'while', 'until', 'before', 'unless', 'because', 'since', 'as', 'with', 'in', 'on', 'for', 'by', 'then', 'now', 'today']);
/** The members a recorded follow-up acts on: the ones listed right after its verb, and none that only appear later ("with help from coder", "after coder finishes"). */
function recordedTargets(sentence: string, verb: RegExp, known: ReadonlyMap<string, string | undefined>): Set<string> {
  const match = new RegExp(verb.source, verb.flags.replace('g', '')).exec(sentence);
  const targets = new Set<string>();
  if (!match || NEGATION.test(sentence.slice(Math.max(0, match.index - 40), match.index))) return targets;
  const ids = new Set([...known.keys()].map(label => label.toLowerCase()));
  const words = (text: string) => text.toLowerCase().split(/[\s,;:]+/).map(word => word.replace(/^[.'‘’"“”]+|[.'‘’"“”]+$/g, '')).filter(Boolean);
  // A state word ("retired", "idle") describes the member that follows it; after the last member it is a statement of its own ("coder-2 is idle").
  const plain = (list: string[]) => list.every((word, index) => ids.has(word) || TARGET_FILLER.has(word) || (TARGET_STATE.has(word) && index < list.length - 1 && (ids.has(list[index + 1]) || TARGET_FILLER.has(list[index + 1]) || TARGET_STATE.has(list[index + 1]))));
  const after = words(sentence.slice(match.index + match[0].length));
  const object: string[] = [];
  let ended = after.length === 0;
  for (const [index, word] of after.entries()) {
    if (ids.has(word) || TARGET_FILLER.has(word) || TARGET_STATE.has(word)) { object.push(word); ended = index === after.length - 1; } else { ended = TARGET_END.has(word); break; }
  }
  if (!plain(object)) return targets;
  // Where the list stops must be plain ("... from the charter"): anything else (", coder reviewed it") leaves it unclear who is meant.
  if (!ended) return targets;
  for (const word of object) if (ids.has(word)) targets.add([...known.keys()].find(label => label.toLowerCase() === word)!);
  return targets;
}

export function offerCovers(changes: readonly Change[], said: readonly string[], reply: string, known: ReadonlyMap<string, string | undefined>, context: AmendContext = {}): boolean {
  const sentences = said.flatMap(sentencesOf);
  const adds = new Map<string, number>(context.priorAdds);
  for (const change of changes) {
    const word = roleWord(change.id);
    const verb = change.op === 'add' ? OFFER_ID : change.op === 'remove' ? REMOVE_VERB : change.op === 'replace' || change.model !== undefined || change.provider !== undefined ? SWAP_VERB : /./;
    // A swap a follow-up records is covered in one form only, "Replace <member> with <model>": the whole record is that sentence, the model it names is the destination, and nothing else (no provider, role or other setting) comes with it.
    const swapRecorded = (sentence: string) => {
      if (!context.recorded || (change.op !== 'replace' && change.model === undefined && change.provider === undefined)) return true;
      if (!said.some(text => sentencesOf(text).length === 1 && sentencesOf(text)[0] === sentence)) return false;
      if (!change.model || Object.entries(change).some(([key, value]) => value !== undefined && !['op', 'id', 'model'].includes(key))) return false;
      const form = new RegExp(`^\\s*(?:please\\s+)?(?:replace|swap|switch|change|upgrade)\\s+(?:the\\s+)?(?:(?:retired|old|dead|idle|stale|unused|stuck)\\s+)*${change.id.replace(/[^\w-]/g, '\\$&')}\\s+(?:with|to)\\s+(?:the\\s+)?(?:model\\s+)?([\\w./:-]+?)\\.?\\s*$`, 'i').exec(sentence);
      const destination = form?.[1].toLowerCase();
      return destination !== undefined && (change.model.toLowerCase() === destination || (!destination.includes('/') && change.model.toLowerCase().endsWith(`/${destination}`)));
    };
    const actsOn = (sentence: string) => swapRecorded(sentence) && (context.recorded ? recordedTargets(sentence, verb, known).has(change.id) : idPattern(change.id).test(sentence) && affirmed(sentence, verb));
    const byId = sentences.some(sentence => change.op === 'add' ? offersId(sentence, change.id) : actsOn(sentence));
    // Moving a member that has run to another model, replacing it and removing it are the user's own call; any other change to an existing member needs the offer to name it.
    // Consent to a proposal is consent to all of it, and a yes carries what the user said with it: an exclusion anywhere in either ("Keep coder-2." in the next sentence, "yes, but not coder-2") fails the removal, never just the sentence that offered it.
    if (change.op !== 'add' && takenOut(`${said.join('\n')}\n${reply}`, change.id, known.get(change.id))) return false;
    const destructive = change.op === 'remove' || change.op === 'replace' || (change.op === 'change' && (change.model !== undefined || change.provider !== undefined) && context.ran?.has(change.id) === true);
    if (destructive || change.op === 'change') {
      if (byId || explicitAmendment(reply, [change], known, context).ok) continue;
      return false;
    }
    if (byId) continue;
    adds.set(word, (adds.get(word) ?? 0) + 1);
    const offered = Math.max(0, ...sentences.filter(sentence => offersRole(sentence, word)).map(sentence => quantityOf(sentence, word)));
    if (adds.get(word)! > offered && !explicitAmendment(reply, [change], known, context).ok) return false;
  }
  return true;
}

/** A follow-up the orchestrator recorded (`team_state`): its id (`F560`) and what it says. */
export interface FollowUpRecord { id: string; text: string }
const FOLLOW_UP_REF = /(?<![\w-])f(\d+)(?![\w-])/gi;
const FOLLOW_UP_YES = /\b(?:done|yes|yep|yeah|ok|okay|approved?|agreed?|go ahead|do it|confirm(?:ed)?|fine|sure|proceed|go for it)\b/i;
// A positive reply says nothing but these: any other word ("skip", "later", "can't", "ignore") may take the yes back, so the reply is no yes.
const FOLLOW_UP_WORDS = new Set(['done', 'yes', 'yep', 'yeah', 'ok', 'okay', 'approved', 'approve', 'agreed', 'agree', 'confirmed', 'confirm', 'fine', 'sure', 'proceed', 'go', 'ahead', 'do', 'it', 'for', 'now', 'please', 'and', 'thanks', 'thank', 'you', 'all', 'the', 'that', 'this', 'good', 'great', 'completed', 'finished', 'those', 'both', 'with']);

/**
 * The follow-ups the user's reply says yes to ("F560 is done", "yes F560", "ok, F560 and F561"): the reply names each by its id, every id it
 * names is one the orchestrator recorded, it reads as a yes, and nothing in it takes the yes back. What the follow-up says then stands as
 * what was put to the user, so a removal it names needs no second question.
 */
/** Whether a reply names a follow-up at all ("F560"), so that a reply that does but answers none is no yes. */
export const namesFollowUp = (reply: string): boolean => new RegExp(FOLLOW_UP_REF.source, 'i').test(reply);

// A question ("Is F560 done?") asks and does not answer.
const ASKS = /^\W*(?:is|are|was|were|did|does|has|have|can|could|will|would|should|shall|what|when|why|how|which|who)\b/i;
// "is", "are" and "was" only in "F560 is done": right after the id and before the word that completes it, never as a question ("F560, is it done").
const COMPLETED = /(?<![\w-])f\d+(?:(?:\s*,\s*|\s+and\s+|\s+)f\d+)*\s+(?:is|are|was|were)\s+(?:now\s+)?(?=(?:done|completed|finished|approved|confirmed|fine|good|ok|okay)(?![\w'-]))/gi;
const positive = (reply: string): boolean => /^[A-Za-z0-9\s.,!'’-]*$/.test(reply) && !ASKS.test(reply) && reply.replace(COMPLETED, match => match.replace(/\s+(?:is|are|was|were)\s+(?:now\s+)?$/i, ' ')).replace(FOLLOW_UP_REF, ' ').toLowerCase().split(/[^a-z']+/).filter(Boolean).every(word => FOLLOW_UP_WORDS.has(word));

export function followUpsAnswered(reply: string, records: readonly FollowUpRecord[]): FollowUpRecord[] {
  const ids = [...new Set([...reply.matchAll(FOLLOW_UP_REF)].map(match => `F${match[1]}`))];
  if (ids.length === 0 || reply.length > 200 || !FOLLOW_UP_YES.test(reply) || !positive(reply)) return [];
  const found = ids.map(id => records.find(record => record.id.toUpperCase() === id));
  return found.every(record => record !== undefined) ? (found as FollowUpRecord[]) : [];
}
