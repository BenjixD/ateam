export const RUN_PREFIX: string;
export function sweepDeadRuns(base: string, isAlive?: (pid: number) => boolean): string[];
export function ownTmp(env?: NodeJS.ProcessEnv, base?: string): () => void;
export default function setup(): Promise<() => void>;
