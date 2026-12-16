// Reading the arguments of the task tools: counts, page tokens, artifacts and assignee lists. Pure; the rules that use them are in TaskService.
import { type Args, str } from '../shared';
import type { Part } from '../protocol';
import type { ArtifactInput } from './TaskStore';

/** A whole number, 0 or more, or undefined if not given. */
export function optionalCount(value: unknown, name: string): number | undefined {
  if (value === undefined || value === null) return undefined;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0) throw new Error(`${name} must be a whole number, 0 or more`);
  return n;
}

/** An opaque page token: where the next page starts, and the last task of this page (to find our place if the list shifted). */
export function encodePageToken(offset: number, lastId: string): string {
  return Buffer.from(JSON.stringify({ o: offset, id: lastId })).toString('base64url');
}

export function decodePageToken(token: string): { offset: number; lastId: string } {
  try {
    const { o, id } = JSON.parse(Buffer.from(token, 'base64url').toString('utf8'));
    if (Number.isInteger(o) && o >= 0 && typeof id === 'string') return { offset: o, lastId: id };
  } catch {
    // falls through to the error
  }
  throw new Error('Invalid pageToken: pass the nextPageToken a previous task_list returned.');
}

/** One `{ name, description?, text? | url? | data? }` from task_update, as an A2A Artifact with one Part. */
export function toArtifactInput(raw: unknown, index: number): ArtifactInput {
  const a = raw as Args | null;
  if (!a || typeof a !== 'object') throw new Error(`artifacts[${index}] must be an object`);
  const name = str(a.name, `artifacts[${index}].name`, { required: true })!;
  const description = str(a.description, `artifacts[${index}].description`);
  const given = (['text', 'url', 'data'] as const).filter(k => a[k] !== undefined && a[k] !== null);
  if (given.length !== 1) throw new Error(`artifacts[${index}] ("${name}") needs exactly one of text, url or data`);
  const kind = given[0];
  if (kind !== 'data' && typeof a[kind] !== 'string') throw new Error(`artifacts[${index}].${kind} must be a string`);
  const part: Part = { [kind]: a[kind] };
  return { name, ...(description ? { description } : {}), parts: [part] };
}

/** The assignee labels in `to`: a label, a list of labels, or either one JSON-encoded in a string. */
export function assigneeLabels(raw: unknown): string[] {
  let value = raw;
  if (typeof value === 'string' && /^\s*(["[])/.test(value)) {
    try {
      value = JSON.parse(value);
    } catch {
      // not JSON: a label that happens to start with a bracket or quote
    }
  }
  if (value === undefined || value === null) return [];
  const list = Array.isArray(value) ? value : [value];
  return list.map(v => String(v).trim()).filter(Boolean);
}
