export const TEST_PREFIXES: string[];
export const TEST_FOLDER: RegExp;
export const RUN_FOLDER: RegExp;
export function leftovers(dir: string, options?: { olderThanMs?: number; now?: number; isAlive?: (pid: number) => boolean }): string[];
export function sizeKb(paths: string[]): number;
