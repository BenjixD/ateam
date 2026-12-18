export interface Ticket { pid: number; started?: string; nonce: string; seq: number; cwd?: string; command?: string; at?: string }
export interface QueueDeps { pid: number; alive: (pid: number) => boolean; startedAt: (pid: number) => string | undefined; now: () => number; sleep: (ms: number) => Promise<void>; write: (text: string) => void }
export interface AcquireOptions { dir: string; slots: number; waitSeconds: number; cwd?: string; command?: string; what?: string; noExitHook?: boolean; deps?: Partial<QueueDeps> }
export function alive(pid: number): boolean;
export function startedAt(pid: number): string | undefined;
export function acquire(options: AcquireOptions): Promise<() => void>;
export function queue(options: { dir: string; slots: number; deps?: Partial<QueueDeps> }): Array<Ticket & { state: 'running' | 'waiting' }>;
