// Nothing of pstack loads or runs: the pin is a record, nothing reads it, and what is read at launch is a fixed, generated copy of three files.
import { readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, test } from 'vitest';
import { PACK_RULES } from '../../server/team/packRules';
import { HEADER, KINDS, PACK, PLUGIN, read, REPO, rel, UPSTREAM, walk } from './helpers';

const code = () => walk(PLUGIN).filter(file => /\.(ts|tsx|mjs|mts|js|json)$/.test(file) && !relative(PLUGIN, file).startsWith('test') && !relative(PLUGIN, file).startsWith('dist') && !file.includes('/pack/') && !file.endsWith('package-lock.json') && !file.includes('/eval-dist/'));

describe('the load surface', () => {
  test('no code of the plugin reads the pin, its table or its snapshot', () => {
    const readers = code().filter(file => /docs\/upstream|UPSTREAM\.md|snapshot\/pstack/.test(readFileSync(file, 'utf8')) && !file.endsWith('packRules.ts'));
    expect(readers.map(rel)).toEqual([]);
  });

  test('the package ships pack/ but not docs/, and depends on no pstack package', () => {
    const pkg = JSON.parse(read(join(PLUGIN, 'package.json'))) as { files: string[]; dependencies?: Record<string, string>; devDependencies?: Record<string, string> };
    expect(pkg.files).toContain('pack/');
    expect(pkg.files.filter(entry => entry.startsWith('docs'))).toEqual([]);
    expect(Object.keys({ ...pkg.dependencies, ...pkg.devDependencies }).filter(name => /pstack/i.test(name))).toEqual([]);
  });

  test('no skill, no hook and no config of a tool in pack/ or the pin\'s folder', () => {
    const names = [...walk(PACK), ...walk(UPSTREAM)].map(file => file.toLowerCase());
    expect(names.filter(file => /(^|\/)skill\.md$|hooks?(\.json|\/)|\.cursor|plugin\.json|settings\.json/.test(file)).map(file => relative(REPO, file))).toEqual([]);
  });

  test('what is read at launch is a fixed list of three, and the generated copy is the file without its header line', () => {
    expect(Object.keys(PACK_RULES).sort()).toEqual([...KINDS]);
    for (const kind of KINDS) expect(PACK_RULES[kind]).toBe(read(join(PACK, 'rules', `${kind}.md`)).replace(HEADER, ''));
    expect(read(join(PLUGIN, 'scripts', 'gen-pack.mjs'))).toContain("const KINDS = ['developer', 'research', 'reviewer'];");
  });

  test('the build regenerates it (a rule edit cannot reach members unbuilt)', () => {
    const pkg = JSON.parse(read(join(PLUGIN, 'package.json'))) as { scripts: Record<string, string> };
    expect(pkg.scripts.build).toContain('npm run gen:pack');
  });
});
