// The key and the defect list are kept off the disk while reviews run: a file mode or a path check does not stop a program of the same owner,
// but a file that does not exist cannot be read. Before the reviews only a commitment is written (the SHA-256 of the key with a salt); the key
// stays in the runner's memory and is written after the last review, and checked against the commitment.
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';

export interface Commitment { sha256: string; salt: string }

export function commit(text: string, salt = randomBytes(16).toString('hex')): Commitment {
  return { sha256: createHash('sha256').update(salt).update('\n').update(text).digest('hex'), salt };
}

export function verify(text: string, commitment: Commitment): boolean {
  return commit(text, commitment.salt).sha256 === commitment.sha256;
}

/** Reads each file into memory and removes it from the disk; the function returned writes them back, once. A file that does not exist is skipped. */
export function holdBack(paths: string[]): { held: string[]; restore: () => void } {
  const kept = paths.filter(path => existsSync(path)).map(path => ({ path, text: readFileSync(path) }));
  for (const { path } of kept) rmSync(path);
  let restored = false;
  return { held: kept.map(entry => entry.path), restore: () => { if (!restored) { restored = true; for (const { path, text } of kept) writeFileSync(path, text); } } };
}
