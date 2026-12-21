// The rules block a developer, reviewer or research member gets in its first prompt (pstack-derived, rewritten; see pack/ and
// its NOTICE). Short on purpose: it is read once at launch and never again. Longer playbooks stay files in pack/, named by path
// and read only when their trigger happens. Nothing of pstack is loaded or run; the text is ours, and its size is tested.
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveRoleKind, type RoleKind } from '../model';
import { PACK_RULES } from './packRules';

export type PackKind = keyof typeof PACK_RULES;

/** The most bytes of the block that goes into a prompt. */
export const PACK_BLOCK_MAX_BYTES = 1500;

/** The plugin's own `pack/` folder (next to `server/` in a checkout, next to `dist/` for the CLI bundle), when it is on disk. */
export function packDir(): string | undefined {
  let here: string;
  try {
    here = dirname(fileURLToPath(import.meta.url));
  } catch {
    return undefined;
  }
  return [join(here, '..', '..', 'pack'), join(here, '..', 'pack')].find(dir => existsSync(join(dir, 'NOTICE')));
}

export const packKindOf = (member: { kind?: RoleKind; label?: string; role?: string }): PackKind | undefined => {
  const kind = resolveRoleKind(member.kind, member.label, member.role);
  return kind && Object.hasOwn(PACK_RULES, kind) ? (kind as PackKind) : undefined;
};

const bytes = (text: string) => Buffer.byteLength(text, 'utf8');

/**
 * The block for a member kind: its rules, with `{pack}` filled in with the folder of the playbooks. The lines that point into the playbooks are
 * optional: they are left out when that folder is not on this machine (`dir` null; always so for a member on another host), and also when the
 * folder's path is so long that the block would pass `PACK_BLOCK_MAX_BYTES` (the cap is on what is rendered, not on the template). Pointer
 * lines are dropped from the last to the first, so the first pointer (the principles) stays for as long as it fits alone.
 */
export function packBlock(kind: PackKind | undefined, dir: string | null = packDir() ?? null): string | undefined {
  if (!kind || !Object.hasOwn(PACK_RULES, kind)) return undefined;
  const lines = PACK_RULES[kind].trimEnd().split('\n');
  const withoutPointers = lines.filter(line => !line.includes('{pack}')).join('\n');
  if (!dir) return withoutPointers;
  const pointers = lines.filter(line => line.includes('{pack}')).length;
  for (let keep = pointers; keep > 0; keep--) {
    let seen = 0;
    const text = lines.filter(line => !line.includes('{pack}') || ++seen <= keep).map(line => line.split('{pack}').join(dir)).join('\n');
    if (bytes(text) <= PACK_BLOCK_MAX_BYTES) return text;
  }
  return withoutPointers;
}
