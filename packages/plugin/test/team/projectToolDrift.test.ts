// The rules and the tool description name project_update's operations and fields; a name that is not in the tool's schema (renamed, removed,
// misspelt) fails here, so a change to the rules or to the tool does not merge half done.
import { describe, expect, test } from 'vitest';
import { GOAL_RULES, PROJECT_RULES, PROJECT_TOOL } from '../../server/team/prompt';
import { projectDescription, projectInput } from '../../server/team/projectTool';

/** Every key of the schema, at any depth (top-level operations and the fields inside them). */
function schemaNames(schema: unknown, into = new Set<string>()): Set<string> {
  const node = schema as { shape?: Record<string, unknown>; unwrap?: () => unknown; element?: unknown };
  if (node.shape) for (const [key, value] of Object.entries(node.shape)) { into.add(key); schemaNames(value, into); }
  else if (node.element) schemaNames(node.element, into);
  else if (node.unwrap) schemaNames(node.unwrap(), into);
  return into;
}

const sentences = (text: string) => text.split(/(?<=[.!?])\s+|\n+/).filter(Boolean);

/** The field names a text uses: a backticked bare or dotted name (`ask`, `goal.version`), and the names in a `{a, b: value}` group. */
export function fieldRefs(text: string): string[] {
  const out = new Set<string>();
  for (const [, span] of text.matchAll(/`([^`]+)`/g)) {
    if (/^[a-z][a-zA-Z]*(\.[a-z][a-zA-Z]*)*$/.test(span)) span.split('.').forEach(part => out.add(part));
  }
  for (const [, group] of text.matchAll(/\{([^{}]*)\}/g)) {
    for (const item of group.split(',')) {
      const name = item.split(':')[0].trim().replace(/[`"']/g, '');
      if (/^[a-z][a-zA-Z]*$/.test(name)) out.add(name);
    }
  }
  return [...out];
}

const names = schemaNames(projectInput);

/** What the design's contract names (research/g5-design.md section 3): all of it must stay in the schema. */
const CONTRACT = ['context', 'add', 'change', 'remove', 'why', 'goal', 'id', 'spec', 'version', 'ask', 'key', 'text', 'proposed', 'cost', 'needAt', 'asked', 'close', 'status', 'answer', 'quote', 'note', 'section', 'scope', 'forget'];

/** The item schema of a top-level operation (the object inside its array, or the object itself). */
function itemOf(op: string) {
  let node = (projectInput.shape as Record<string, any>)[op];
  while (node && !node.shape) node = node.element ?? node.unwrap?.();
  return node as { shape: Record<string, { safeParse: (value: unknown) => { success: boolean } }> } | undefined;
}

/** Examples written as `op` {field, field: value}: the required fields of the operation's item that the example leaves out. */
function missingRequired(text: string): { count: number; missing: string[] } {
  const examples = [...text.matchAll(/`([a-z]+)` \{([^{}]*)\}/g)].filter(([, op]) => itemOf(op));
  const missing = examples.flatMap(([, op, group]) => {
    const given = new Set(fieldRefs(`{${group}}`));
    return Object.entries(itemOf(op)!.shape).filter(([name, value]) => !value.safeParse(undefined).success && !given.has(name)).map(([name]) => `${op}.${name}`);
  });
  return { count: examples.length, missing };
}

const aboutTool = (text: string) => sentences(text).filter(sentence => sentence.includes(PROJECT_TOOL));
const unknown = (refs: string[]) => refs.filter(ref => !names.has(ref));

describe('the project_update schema and the text that names it', () => {
  test('the schema keeps every operation and field of the contract', () => {
    expect(CONTRACT.filter(name => !names.has(name))).toEqual([]);
  });

  test('every name in the tool description is in the schema, and the description names every operation and field', () => {
    expect(unknown(fieldRefs(projectDescription))).toEqual([]);
    expect(fieldRefs(projectDescription).length).toBeGreaterThan(10);
    const bare = (name: string) => new RegExp(`\\b${name}\\b`).test(projectDescription);
    expect([...names].filter(name => !bare(name))).toEqual([]);
  });

  test('every name the goal rules and the project rules use about project_update is in the schema', () => {
    const refs = [...aboutTool(GOAL_RULES), ...aboutTool(PROJECT_RULES('/team/PROJECT.md'))].flatMap(fieldRefs);
    expect(unknown(refs)).toEqual([]);
  });

  test('every operation example in the rules (`op` {a, b}) names all the fields its item requires', () => {
    const examples = [GOAL_RULES, PROJECT_RULES('/team/PROJECT.md')].map(missingRequired);
    expect(examples.flatMap(found => found.missing)).toEqual([]);
    expect(examples.reduce((sum, found) => sum + found.count, 0)).toBeGreaterThanOrEqual(4);
  });

  test('an example that leaves out a required field is caught (the check can fail)', () => {
    expect(missingRequired('Use `note` {section: answers, text, quote} and `ask` {goal, key, text, proposed, cost}.').missing).toEqual(['note.scope']);
  });

  test('a name that is not in the schema is caught (the check can fail)', () => {
    expect(unknown(fieldRefs('Call project_update with `askk`, `goal.versoin` and {goal, nope: 1, key}.'))).toEqual(['askk', 'versoin', 'nope']);
    expect(unknown(fieldRefs('Call project_update with `ask` and `goal.version` and {goal, key: "scale"}.'))).toEqual([]);
  });
});
