#!/usr/bin/env node
/**
 * fake-agent-mcp-server.mjs — a tiny real stdio MCP server standing in for the
 * agent-mcp child at the EXTERNAL process boundary. It records its own pid, one
 * line per start, in the file named by `FAKE_AGENT_MCP_PID_FILE`, so a test can
 * count the children a run spawned and check each one is gone afterwards
 * (432c9933 AC2). It answers just the tools a dispatch cycle calls:
 * `agent_read`, `task`, `result`, `usage_query`. No model call is made.
 * Test-only; not product code.
 */
import { appendFileSync } from 'node:fs';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { ListToolsRequestSchema, CallToolRequestSchema } from '@modelcontextprotocol/sdk/types.js';

const pidFile = process.env.FAKE_AGENT_MCP_PID_FILE;
if (pidFile) appendFileSync(pidFile, `${process.pid}\n`);

const TOOLS = ['agent_read', 'task', 'result', 'usage_query'];

const server = new Server(
  { name: 'fake-agent-mcp', version: '1.0.0' },
  { capabilities: { tools: {} } }
);

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: TOOLS.map((name) => ({ name, description: name, inputSchema: { type: 'object', properties: {} } })),
}));

const reply = (value) => ({ content: [{ type: 'text', text: JSON.stringify(value) }] });

server.setRequestHandler(CallToolRequestSchema, async (req) => {
  const args = req.params.arguments ?? {};
  switch (req.params.name) {
    case 'agent_read':
      return reply({ name: args.name });
    case 'task':
      return reply({ task_id: `fake-task-${process.pid}`, status: 'pending' });
    case 'result':
      return reply({ status: 'completed', result: 'ok' });
    case 'usage_query':
      return reply({ rows: [] });
    default:
      return { isError: true, content: [{ type: 'text', text: `[UNKNOWN_TOOL] ${req.params.name}` }] };
  }
});

await server.connect(new StdioServerTransport());
