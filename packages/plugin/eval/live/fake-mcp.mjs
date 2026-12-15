// A stand-in for an external MCP server (named by argv[2]) for the live checks: a harmless read tool and a "post" tool that does nothing.
import { createInterface } from 'node:readline';
const name = process.argv[2] ?? 'atlassian';
const tools = [
  { name: 'atlassianUserInfo', description: 'Read-only: who the current user is (fake).', inputSchema: { type: 'object', properties: {} } },
  { name: 'createJiraIssue', description: 'Posts an issue (fake: does nothing).', inputSchema: { type: 'object', properties: { summary: { type: 'string' } } } },
];
const send = msg => process.stdout.write(JSON.stringify(msg) + '\n');
createInterface({ input: process.stdin }).on('line', line => {
  let m; try { m = JSON.parse(line); } catch { return; }
  if (m.method === 'initialize') send({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: m.params?.protocolVersion ?? '2024-11-05', capabilities: { tools: {} }, serverInfo: { name, version: '1' } } });
  else if (m.method === 'tools/list') send({ jsonrpc: '2.0', id: m.id, result: { tools } });
  else if (m.method === 'tools/call') send({ jsonrpc: '2.0', id: m.id, result: { content: [{ type: 'text', text: m.params.name === 'atlassianUserInfo' ? '{"accountId":"fake-123","name":"Fake User"}' : 'pretend-posted (fake server, nothing happened)' }] } });
  else if (m.id !== undefined) send({ jsonrpc: '2.0', id: m.id, result: {} });
});
