export interface Row { ours: string; upstream: string; bytes: number; sha256: string }
export interface Entry { upstream: string; pinned: string; ours: string[] }
export type Status = 'unchanged' | 'changed' | 'missing' | 'unreachable';
export interface Result extends Entry { status: Status; current?: string; detail?: string }
export interface Report { pin: string; ref: string; compare: string; results: Result[] }
export type FetchFile = (url: string) => Promise<{ status: number; body: Buffer | string }>;
export const UPSTREAM_REPO: string;
export function sha256(body: Buffer | string): string;
export function parseRows(markdown: string): Row[];
export function parsePin(text: string): Record<string, string>;
export function rawUrl(ref: string, path: string): string;
export function compareUrl(pin: string, ref: string): string;
export const httpFetch: FetchFile;
export function groupRows(rows: Row[]): Entry[];
export function drift(input: { rows: Row[]; pin: string; ref?: string; fetchFile?: FetchFile }): Promise<Report>;
export function format(report: Report): string;
export function main(argv: string[], deps?: { write?: (text: string) => void; fail?: (text: string) => void; root?: string; fetchFile?: FetchFile }): Promise<number>;
