import { join } from 'node:path';
import { agentTeamsHome } from '../shared';

/** The user's inbox, `~/.agent-teams/inbox.jsonl`: what an always-on orchestrator leaves for the user. `server/inbox` reads and writes it. */
export const inboxFile = (env: NodeJS.ProcessEnv = process.env): string => join(agentTeamsHome(env), 'inbox.jsonl');
