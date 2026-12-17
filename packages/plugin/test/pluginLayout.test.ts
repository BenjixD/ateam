// Paseo refuses to load a plugin whose modules are outside client/, server/ and shared/ ("Plugin modules belong in ..."); the esbuild build
// and the type check do not, so a relative import that leaves those folders only fails when the plugin is reloaded. This finds it first.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { describe, expect, test } from 'vitest';

const ROOT = resolve(__dirname, '..');
const ALLOWED = ['client', 'server', 'shared'];
const walk = (dir: string): string[] =>
  readdirSync(dir).flatMap(name => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? (name === 'node_modules' ? [] : walk(path)) : /\.(ts|tsx)$/.test(name) ? [path] : [];
  });

describe('the plugin\'s modules', () => {
  test('import only from client/, server/ and shared/ (and packages)', () => {
    const outside: string[] = [];
    for (const folder of ALLOWED.filter(name => { try { return statSync(join(ROOT, name)).isDirectory(); } catch { return false; } })) {
      for (const file of walk(join(ROOT, folder))) {
        for (const [, spec] of readFileSync(file, 'utf8').matchAll(/(?:from|import\()\s*['"](\.{1,2}\/[^'"]*)['"]/g)) {
          const target = relative(ROOT, resolve(dirname(file), spec));
          if (!ALLOWED.some(name => target === name || target.startsWith(name + sep))) outside.push(`${relative(ROOT, file)} -> ${spec}`);
        }
      }
    }
    expect(outside).toEqual([]);
  });
});
