#!/usr/bin/env node
// A stand-in for iterm-mcp 2.0 in the routing eval: iterm-mcp v1.2.6's server in dry-run mode, listing only the tools design 4 keeps
// (no launch_agents, no project or task tools), so the orchestrator sees the pane tools it will have after the split.
// Usage: node iterm-shim.mjs <path to iterm-mcp's build/index.js>
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';

const KEPT = new Set(['create_session', 'create_sessions', 'list_sessions', 'write_to_terminal', 'send_to_sessions', 'send_keys', 'send_control_character', 'read_terminal_output', 'wait_for_sessions', 'close_sessions']);
const child = spawn('node', [process.argv[2]], { stdio: ['pipe', 'pipe', 'inherit'], env: { ...process.env, ITERM_MCP_DRY_RUN: '1', ITERM_MCP_NO_INSTRUCTIONS: '1' } });
child.on('exit', code => process.exit(code ?? 0));
process.stdin.on('end', () => child.stdin.end());
createInterface({ input: process.stdin }).on('line', line => child.stdin.write(line + '\n'));
createInterface({ input: child.stdout }).on('line', line => {
  try {
    const message = JSON.parse(line);
    if (Array.isArray(message.result?.tools)) message.result.tools = message.result.tools.filter(tool => KEPT.has(tool.name));
    process.stdout.write(JSON.stringify(message) + '\n');
  } catch {
    process.stdout.write(line + '\n');
  }
});
