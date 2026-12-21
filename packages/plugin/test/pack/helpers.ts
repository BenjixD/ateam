import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const PLUGIN = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
export const REPO = resolve(PLUGIN, '..', '..');
export const PACK = join(PLUGIN, 'pack');
export const UPSTREAM = join(REPO, 'docs', 'upstream', 'pstack');
export const KINDS = ['developer', 'research', 'reviewer'] as const;

export const read = (path: string): string => readFileSync(path, 'utf8');

export const walk = (dir: string): string[] =>
  readdirSync(dir).flatMap(name => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? (name === 'node_modules' ? [] : walk(path)) : [path];
  });

/** Every file of the pack that is read by a model: rules and playbooks. */
export const packMarkdown = (): string[] => walk(PACK).filter(file => file.endsWith('.md')).sort();

export const rel = (path: string): string => relative(REPO, path);

export const HEADER = /^<!-- Derived from pstack \(cursor\/plugins, MIT, Lauren Tan\) at ([0-9a-f]{7,40}); see NOTICE\. -->\n/;

export const PRECEDENCE = "Team rules win. If this text differs from your charter, your task, the orchestrator's rules, the test limits or the allowed model list, follow those and tell the orchestrator.";
