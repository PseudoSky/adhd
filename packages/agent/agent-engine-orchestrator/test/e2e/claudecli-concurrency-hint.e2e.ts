/**
 * 424b6362 (R3-PAR-B) AC4/AC6 e2e (ADR-0009 e2e lane).
 *
 * - AC4 (wired): the REAL loopback bridge, with the provider's hook, advertises readOnlyHint on
 *   exactly task / tasks_batch / agent in tools/list (real MCP client over HTTP).
 * - AC6 (race-safety): the real taskTool -> Orchestrator -> ClaudeCliProvider -> bridge ->
 *   McpClientRegistry -> stdio server chain, driven by a stand-in `claude` that fires its tool calls
 *   SIMULTANEOUSLY (fake-claude-mcp.mjs `parallel:true`). Per-run caps must be exact under that race.
 * AC5 uses the live Claude provider in claudecli-concurrency-hint.live.e2e.ts.
 */
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

import { taskTool } from '../../src/tools/task.js';
import {
  AGENT_MCP_SERVER_NAME,
  concurrencyHintAnnotations,
} from '../../src/providers/claudecli.js';
import { startToolBridge } from '../../src/providers/claudecli-tool-bridge.js';
import type { EngineLogger } from '../../src/interfaces.js';
import {
  FAKE_CLAUDE,
  makeBridgeEnv,
  type IBridgeEnv,
} from '../fixtures/bridge-env.js';

const COUNTING = fileURLToPath(
  new URL('../fixtures/counting-mcp-server.mjs', import.meta.url),
);
const logger: EngineLogger = {
  info: () => {},
  warn: () => {},
  error: () => {},
  debug: () => {},
};

const scratch: string[] = [];
const envs: IBridgeEnv[] = [];
afterEach(() => {
  for (const e of envs.splice(0)) e.dispose();
  for (const d of scratch.splice(0))
    rmSync(d, { recursive: true, force: true });
});
function freshDir(prefix: string): string {
  const d = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  scratch.push(d);
  return d;
}

describe('424b6362 AC4: the real bridge advertises the concurrency hint on exactly the three tools', () => {
  it('424b6362 AC4: tools/list over HTTP carries readOnlyHint for task/tasks_batch/agent and nothing else', async () => {
    const names = ['task', 'tasks_batch', 'agent', 'task_status', 'bump'];
    const bridge = await startToolBridge({
      tools: names.map((n) => ({
        name: `${AGENT_MCP_SERVER_NAME}__${n}`,
        description: 'd',
        inputSchema: { type: 'object' as const },
      })),
      logger,
      executeTool: async () => ({ result: '', isError: false }),
      toolAnnotations: (tool, _def, server) =>
        concurrencyHintAnnotations(tool, server),
    });
    const client = new Client({ name: 't', version: '0' });
    try {
      await client.connect(
        new StreamableHTTPClientTransport(
          new URL(`${bridge.baseUrl}/mcp/${AGENT_MCP_SERVER_NAME}`),
          {
            requestInit: {
              headers: { Authorization: `Bearer ${bridge.token}` },
            },
          },
        ),
      );
      const listed = (await client.listTools()).tools;
      const hinted = listed
        .filter((t) => t.annotations?.readOnlyHint === true)
        .map((t) => t.name)
        .sort();
      expect(hinted).toEqual(['agent', 'task', 'tasks_batch']);
      for (const t of listed.filter((x) => !hinted.includes(x.name)))
        expect(t.annotations).toBeUndefined();
    } finally {
      await client.close();
      await bridge.close();
    }
  });
});

describe("95ee2a24 AC1: a foreign server's same-named tools get no readOnlyHint from the real bridge", () => {
  it("95ee2a24 AC1: tools/list on a foreign route carries no annotations while agent-mcp's own route is hinted", async () => {
    const names = ['task', 'tasks_batch', 'agent'];
    const mk = (server: string) =>
      names.map((n) => ({
        name: `${server}__${n}`,
        description: 'd',
        inputSchema: { type: 'object' as const },
      }));
    const bridge = await startToolBridge({
      tools: [...mk(AGENT_MCP_SERVER_NAME), ...mk('foreign')],
      logger,
      executeTool: async () => ({ result: '', isError: false }),
      toolAnnotations: (tool, _def, server) =>
        concurrencyHintAnnotations(tool, server),
    });
    const list = async (server: string) => {
      const client = new Client({ name: 't', version: '0' });
      try {
        await client.connect(
          new StreamableHTTPClientTransport(
            new URL(`${bridge.baseUrl}/mcp/${server}`),
            {
              requestInit: {
                headers: { Authorization: `Bearer ${bridge.token}` },
              },
            },
          ),
        );
        return (await client.listTools()).tools;
      } finally {
        await client.close();
      }
    };
    try {
      const own = await list(AGENT_MCP_SERVER_NAME);
      expect(own.map((t) => t.annotations?.readOnlyHint)).toEqual([
        true,
        true,
        true,
      ]);
      const foreign = await list('foreign');
      expect(foreign.map((t) => t.name).sort()).toEqual([
        'agent',
        'task',
        'tasks_batch',
      ]);
      for (const t of foreign)
        expect(
          t.annotations,
          `foreign ${t.name} must not be hinted`,
        ).toBeUndefined();
    } finally {
      await bridge.close();
    }
  });
});

describe('424b6362 AC6: per-run caps are exact under simultaneous same-message bridged calls', () => {
  const bumpEnv = (maxLoops: number): { env: IBridgeEnv; counter: string } => {
    const work = freshDir('adhd-par-race-');
    const counter = join(work, 'counter.txt');
    const env = makeBridgeEnv({
      claudePath: FAKE_CLAUDE,
      maxLoops,
      mcpServers: {
        counter: {
          transport: 'stdio',
          command: process.execPath,
          args: [COUNTING],
          env: {
            COUNTING_COUNTER_FILE: counter,
            COUNTING_PID_FILE: join(work, 'pids.txt'),
          },
        },
      },
      subprocessEnv: { ADHD_FAKE_CLAUDE_OUT: join(work, 'self.json') },
    });
    envs.push(env);
    return { env, counter };
  };
  const runs = (counter: string): number =>
    existsSync(counter)
      ? readFileSync(counter, 'utf8').split('\n').filter(Boolean).length
      : 0;
  const simultaneous = (n: number): string =>
    JSON.stringify({
      parallel: true,
      calls: Array.from({ length: n }, () => ({
        server: 'counter',
        tool: 'bump',
      })),
    });

  it('424b6362 AC6: maxToolLoops=1 with two simultaneous calls executes exactly one (the other gets MAX_TOOL_LOOPS_EXCEEDED)', async () => {
    const { env, counter } = bumpEnv(1);
    const out = await taskTool(
      { agent_name: 'bridge-agent', prompt: simultaneous(2) },
      env.deps,
    );
    expect(runs(counter)).toBe(1);
    expect(env.hookCounts).toEqual({ pre: 2, post: 1, transform: 1 });
    expect(out.status).toBe('failed');
    const [failed] = env.events(out.task_id, 'TASK_FAILED');
    expect(String(failed?.['error'])).toContain('[MAX_TOOL_LOOPS_EXCEEDED]');
  }, 60_000);

  it('424b6362 AC6: maxToolLoops=3 with three simultaneous calls executes all three, each with its own bridge call id', async () => {
    const { env, counter } = bumpEnv(3);
    const out = await taskTool(
      { agent_name: 'bridge-agent', prompt: simultaneous(3) },
      env.deps,
    );
    expect(out.status).toBe('completed');
    expect(runs(counter)).toBe(3);
    expect(env.hookCounts).toEqual({ pre: 3, post: 3, transform: 3 });
    const ids = env
      .events(out.task_id, 'TOOL_CALL')
      .map((e) => e['callId'])
      .filter(Boolean);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids.length).toBeGreaterThanOrEqual(3);
  }, 60_000);
});
