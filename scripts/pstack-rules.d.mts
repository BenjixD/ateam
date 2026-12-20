export interface Rule { cls: string; decision: string; negatable: boolean | 'near'; pattern: RegExp }
export interface Finding { cls: string; decision: string; sentence: string; match: string }
export const RULES: Rule[];
export const DECISIONS: string[];
export function decisionsOf(rule: Rule): string[];
export function sentenceHash(sentence: string): string;
export function sentencesOf(text: string): string[];
export function scan(text: string, allow?: Set<string>): Finding[];
