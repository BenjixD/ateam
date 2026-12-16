import { chmodSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Exec, ExecResult } from '../../server/autostart/exec';

export const tmp = (prefix: string): string => realpathSync(mkdtempSync(join(tmpdir(), `agent-teams-${prefix}-`)));

export const ok = (stdout = ''): ExecResult => ({ code: 0, stdout, stderr: '', timedOut: false });
export const fail = (code: number, stderr = ''): ExecResult => ({ code, stdout: '', stderr, timedOut: false });

/** An Exec that records every call and answers from `answer` (default: success with no output). */
export function fakeExec(answer: (file: string, args: string[]) => ExecResult | undefined = () => undefined): { exec: Exec; calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    exec: async (file, args) => {
      calls.push([file, ...args].join(' '));
      return answer(file, args) ?? ok();
    },
  };
}

/** A team.json in `dir/<id>/`. */
export function writeTeam(dir: string, id: string, extra: Record<string, unknown> = {}, agentId: string | null = `ag_${id}`): void {
  mkdirSync(join(dir, id), { recursive: true });
  const team = {
    id, name: id, workspaceId: 'w', directory: '/x', serverId: 'srv', createdAt: 'now',
    members: agentId ? [{ label: 'orchestrator', serverId: 'srv', agentId, provider: 'opencode', addedAt: 'now' }] : [],
    ...extra,
  };
  writeFileSync(join(dir, id, 'team.json'), JSON.stringify(team));
}

/** An executable shell script. */
export function script(path: string, body: string): void {
  writeFileSync(path, `#!/bin/sh\n${body}\n`);
  chmodSync(path, 0o755);
}
