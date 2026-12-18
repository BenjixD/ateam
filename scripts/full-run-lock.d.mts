import type { AcquireOptions, QueueDeps, Ticket } from './run-queue.mjs';
export { alive, startedAt } from './run-queue.mjs';
export const DEFAULT_SLOTS: number;
export const DEFAULT_WAIT_SECONDS: number;
export interface LockOptions { env?: NodeJS.ProcessEnv; deps?: Partial<QueueDeps>; slots?: number; waitSeconds?: number; dir?: string; cwd?: string; command?: string; noExitHook?: boolean }
export function isFullRun(args: string[]): boolean;
export function acquire(options?: LockOptions): Promise<() => void>;
export function holders(options?: LockOptions): Array<Ticket & { state: 'running' | 'waiting' }>;
