// What the opencode session says about itself. `opencode session export` is the public way to read it.
import { execFile } from 'node:child_process';
import { SESSION_ID } from './ids';

export interface SessionInfo {
  id: string;
  /** The directory the session runs in: the only place the Paseo bridge binds its tools (spike C1). */
  directory: string;
  /** Set for a subagent's session. */
  parentId?: string;
  title?: string;
}

export type SessionReader = (sessionId: string) => Promise<SessionInfo>;

export function parseSessionExport(text: string, sessionId: string): SessionInfo {
  const info = (JSON.parse(text) as { info?: Record<string, any> }).info;
  const directory = info?.location?.directory ?? info?.directory;
  if (!info || typeof directory !== 'string' || !directory) throw new Error(`opencode did not report a directory for session ${sessionId}`);
  const parent = info.parentID ?? info.parentId ?? info.parent?.id;
  return {
    id: typeof info.id === 'string' ? info.id : sessionId,
    directory,
    ...(typeof parent === 'string' && parent ? { parentId: parent } : {}),
    ...(typeof info.title === 'string' && info.title ? { title: info.title } : {}),
  };
}

export const readSession: SessionReader = sessionId => {
  if (!SESSION_ID.test(sessionId)) return Promise.reject(new Error(`"${sessionId}" is not an opencode session id (ses_...)`));
  return new Promise((resolve, reject) => {
    execFile('opencode', ['session', 'export', sessionId], { maxBuffer: 1 << 30 }, (error, stdout) => {
      if (error) return reject(new Error(`could not read session ${sessionId} with \`opencode session export\`: ${error.message}`));
      try {
        resolve(parseSessionExport(stdout, sessionId));
      } catch (parseError) {
        reject(parseError as Error);
      }
    });
  });
};
