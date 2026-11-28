/**
 * guards: AgentMcpRunner keeps a dead agent-mcp client forever (every later call fails), or reconnects without bound, or re-sends a call that may already have run (a duplicated billed task)
 * tier: S
 * cites: backlog 1938474d AC1, AC2, AC3 (unit half; the e2e half is test/e2e/agent-runner-reconnect.e2e.ts)
 * tags: regression:1938474d
 * teeth: before the fix (the new types and error class present, no reconnect logic) `npx nx run dispatch-orchestrator:test -- agent-runner-reconnect` exited 1 with 18 failed | 3 passed; with 'task' added to READ_ONLY_TOOLS it exits 1 with 3 failed (the mid-flight `task` cases).
 *
 * agent-runner-reconnect.spec.ts - 1938474d. `AgentMcpRunner` over a scriptable fake `IMcpToolClient` that can die.
 *
 * The fake models what the real stdio client reports: an exit event (`onExit`, with exit code and a stderr tail)
 * and calls that reject with the SDK's `McpError(ConnectionClosed)` once the transport is gone. The runner's own
 * reconnect policy is exercised for real; nothing here spawns a process.
 *
 * Policy under test:
 *   - A client that has exited is dropped; the NEXT call spawns exactly one new client through the same factory.
 *   - A reconnect that fails, or a retried read that fails again, raises `AgentMcpUnavailableError` (typed,
 *     with the child's exit code and stderr tail) after ONE reconnect: never a loop, never a hang.
 *   - A call that dies mid-flight is retried only when it is a read-only tool. A `task`/`agent_create`/`agent`
 *     call may already have executed, so it is NOT re-sent (no duplicated billed call); its error is typed.
 *   - Tool errors (`isError`) and request timeouts are not transport deaths and never trigger a reconnect.
 */
import { ErrorCode, McpError } from '@modelcontextprotocol/sdk/types.js';
import { describe, expect, it } from 'vitest';
import {
  AgentMcpRunner,
  AgentMcpToolError,
  AgentMcpUnavailableError,
  type ChildExitInfo,
  type IMcpToolClient,
  type McpCallToolResult,
} from '../../src/lib/agent-runner.js';

type Handler = (name: string, args: Record<string, unknown> | undefined) => McpCallToolResult | Promise<McpCallToolResult>;

/** A fake client that records calls, can be killed, and reports its exit to registered listeners. */
class MortalClient implements IMcpToolClient {
  readonly calls: string[] = [];
  private listeners: Array<(info: ChildExitInfo) => void> = [];
  dead = false;
  closed = 0;

  constructor(
    readonly index: number,
    private readonly handler: Handler,
    private readonly connectError?: { error: Error; exit?: ChildExitInfo },
  ) {}

  onExit(listener: (info: ChildExitInfo) => void): void {
    this.listeners.push(listener);
  }

  async connect(): Promise<void> {
    if (this.connectError) {
      this.dead = true;
      if (this.connectError.exit) this.emitExit(this.connectError.exit);
      throw this.connectError.error;
    }
  }

  /** The child dies: listeners hear about it, later calls reject as a closed transport. */
  kill(info: ChildExitInfo = { exitCode: 137, signal: 'SIGKILL', stderrTail: 'killed' }): void {
    this.dead = true;
    this.emitExit(info);
  }

  /** The child dies while a call is in flight: the pending call rejects, and the exit is reported. */
  async callTool(params: { name: string; arguments?: Record<string, unknown> }): Promise<McpCallToolResult> {
    this.calls.push(params.name);
    if (this.dead) throw new McpError(ErrorCode.ConnectionClosed, 'Connection closed');
    return this.handler(params.name, params.arguments);
  }

  async close(): Promise<void> {
    this.closed++;
  }

  private emitExit(info: ChildExitInfo): void {
    for (const l of this.listeners) l(info);
  }
}

const ok = (value: unknown): McpCallToolResult => ({ content: [{ type: 'text', text: JSON.stringify(value) }] });

function harness(
  handler: Handler,
  connectErrors: Record<number, { error: Error; exit?: ChildExitInfo }> = {},
): { runner: AgentMcpRunner; clients: MortalClient[] } {
  const clients: MortalClient[] = [];
  const runner = new AgentMcpRunner({
    command: 'unused',
    clientFactory: () => {
      const index = clients.length;
      const client = new MortalClient(index, handler, connectErrors[index]);
      clients.push(client);
      return client;
    },
  });
  return { runner, clients };
}

describe('1938474d AC1: the next call after the child exits reconnects once and succeeds', () => {
  it('1938474d AC1: kill between two calls, then the second call runs on a NEW client from the same factory', async () => {
    const { runner, clients } = harness((name) => ok({ served_by_call: name }));
    await runner.callTool('agent_read', { name: 'a' });
    expect(clients).toHaveLength(1);

    clients[0]!.kill();
    const second = await runner.callTool<{ served_by_call: string }>('agent_read', { name: 'a' });

    expect(second.served_by_call).toBe('agent_read');
    expect(clients).toHaveLength(2);
    expect(clients[1]!.calls).toEqual(['agent_read']);
    // The dead client was not asked to carry the second call.
    expect(clients[0]!.calls).toEqual(['agent_read']);
  });

  it('1938474d AC1: two concurrent calls after a death share ONE reconnect', async () => {
    const { runner, clients } = harness(() => ok({}));
    await runner.callTool('agent_read', {});
    clients[0]!.kill();

    await Promise.all([runner.callTool('agent_read', {}), runner.callTool('result', { task_id: 't' })]);

    expect(clients).toHaveLength(2);
    expect(clients[1]!.calls.sort()).toEqual(['agent_read', 'result']);
  });

  it('1938474d AC1: the exit is reported to the host through onChildExit', async () => {
    const seen: ChildExitInfo[] = [];
    const clients: MortalClient[] = [];
    const runner = new AgentMcpRunner({
      command: 'unused',
      onChildExit: (info) => seen.push(info),
      clientFactory: () => {
        const c = new MortalClient(clients.length, () => ok({}));
        clients.push(c);
        return c;
      },
    });
    await runner.callTool('agent_read', {});
    clients[0]!.kill({ exitCode: 9, signal: null, stderrTail: 'fatal: nope' });

    expect(seen).toEqual([{ exitCode: 9, signal: null, stderrTail: 'fatal: nope' }]);
  });
});

describe('1938474d AC2: a second consecutive failure is a typed AgentMcpUnavailableError, never a hang', () => {
  it('1938474d AC2: the reconnect itself fails -> AgentMcpUnavailableError carrying exit code and stderr tail, one reconnect only', async () => {
    const { runner, clients } = harness(() => ok({}), {
      1: {
        error: new McpError(ErrorCode.ConnectionClosed, 'Connection closed'),
        exit: { exitCode: 7, signal: null, stderrTail: 'config error: ADHD_AGENT_TRANSPORT invalid' },
      },
    });
    await runner.callTool('agent_read', {});
    clients[0]!.kill();

    const failure = await runner.callTool('agent_read', {}).then(
      () => undefined,
      (e: unknown) => e,
    );

    expect(failure).toBeInstanceOf(AgentMcpUnavailableError);
    const err = failure as AgentMcpUnavailableError;
    expect(err.exitCode).toBe(7);
    expect(err.stderrTail).toBe('config error: ADHD_AGENT_TRANSPORT invalid');
    expect(err.name).toBe('AgentMcpUnavailableError');
    expect(err.message).toContain('7');
    // Exactly one reconnect attempt was made.
    expect(clients).toHaveLength(2);
  });

  it('1938474d AC2: a retried read that dies again -> AgentMcpUnavailableError after ONE reconnect', async () => {
    let killNext = 2; // the first two clients die when their first call lands
    const clients: MortalClient[] = [];
    const runner = new AgentMcpRunner({
      command: 'unused',
      clientFactory: () => {
        const c = new MortalClient(clients.length, () => ok({}));
        if (killNext-- > 0) {
          const original = c.callTool.bind(c);
          c.callTool = async (params) => {
            c.calls.push(params.name);
            c.kill({ exitCode: 1, signal: null, stderrTail: `boom from child ${c.index}` });
            return original(params);
          };
        }
        clients.push(c);
        return c;
      },
    });

    const err = await runner.callTool('result', { task_id: 't' }).then(
      () => undefined,
      (e: unknown) => e,
    );

    expect(err).toBeInstanceOf(AgentMcpUnavailableError);
    expect((err as AgentMcpUnavailableError).stderrTail).toBe('boom from child 1');
    expect(clients).toHaveLength(2);
  });

  it('1938474d AC2: after an AgentMcpUnavailableError the runner is not wedged: a later call reconnects and succeeds', async () => {
    const { runner, clients } = harness(() => ok({ fine: true }), {
      1: { error: new McpError(ErrorCode.ConnectionClosed, 'Connection closed'), exit: { exitCode: 2, signal: null, stderrTail: 'x' } },
    });
    await runner.callTool('agent_read', {});
    clients[0]!.kill();
    await expect(runner.callTool('agent_read', {})).rejects.toBeInstanceOf(AgentMcpUnavailableError);

    await expect(runner.callTool('agent_read', {})).resolves.toEqual({ fine: true });
    expect(clients).toHaveLength(3);
  });

  it('1938474d AC2: a first-ever connect failure is typed too, with the child exit code', async () => {
    const { runner } = harness(() => ok({}), {
      0: {
        error: new Error('spawn failed'),
        exit: { exitCode: 127, signal: null, stderrTail: 'command not found' },
      },
    });

    const err = await runner.callTool('agent_read', {}).then(
      () => undefined,
      (e: unknown) => e,
    );

    expect(err).toBeInstanceOf(AgentMcpUnavailableError);
    expect((err as AgentMcpUnavailableError).exitCode).toBe(127);
    expect((err as AgentMcpUnavailableError).stderrTail).toBe('command not found');
  });
});

describe('1938474d AC3: a call that may already have run is never re-sent (no duplicated billed task)', () => {
  it('1938474d AC3: a `task` call that dies mid-flight is sent exactly once across all clients and surfaces a typed error', async () => {
    const clients: MortalClient[] = [];
    const runner = new AgentMcpRunner({
      command: 'unused',
      clientFactory: () => {
        const c = new MortalClient(clients.length, () => ok({ task_id: 'task-1', status: 'pending' }));
        if (clients.length === 0) {
          // The child dies after the request was written: the call rejects as a closed transport.
          c.callTool = async (params) => {
            c.calls.push(params.name);
            c.kill({ exitCode: 137, signal: 'SIGKILL', stderrTail: 'oom' });
            throw new McpError(ErrorCode.ConnectionClosed, 'Connection closed');
          };
        }
        clients.push(c);
        return c;
      },
    });

    const err = await runner.callTool('task', { agent_name: 'a', prompt: 'p', background: true }).then(
      () => undefined,
      (e: unknown) => e,
    );

    expect(err).toBeInstanceOf(AgentMcpUnavailableError);
    expect((err as AgentMcpUnavailableError).callMayHaveExecuted).toBe(true);
    expect((err as AgentMcpUnavailableError).tool).toBe('task');
    const taskSends = clients.flatMap((c) => c.calls).filter((n) => n === 'task');
    expect(taskSends).toHaveLength(1);
    expect(clients).toHaveLength(1);
  });

  it('1938474d AC3: after that failure the NEXT call reconnects, and the earlier task is not re-fired by the reconnect', async () => {
    const clients: MortalClient[] = [];
    const runner = new AgentMcpRunner({
      command: 'unused',
      clientFactory: () => {
        const c = new MortalClient(clients.length, (name) => ok({ task_id: 'task-1', status: name === 'result' ? 'completed' : 'pending' }));
        if (clients.length === 0) {
          c.callTool = async (params) => {
            c.calls.push(params.name);
            c.kill();
            throw new McpError(ErrorCode.ConnectionClosed, 'Connection closed');
          };
        }
        clients.push(c);
        return c;
      },
    });
    await expect(runner.callTool('task', { prompt: 'p' })).rejects.toBeInstanceOf(AgentMcpUnavailableError);

    const polled = await runner.callTool<{ status: string }>('result', { task_id: 'task-1' });

    expect(polled.status).toBe('completed');
    expect(clients).toHaveLength(2);
    expect(clients.flatMap((c) => c.calls)).toEqual(['task', 'result']);
  });

  it('1938474d AC3: a read-only call (`result`) that dies mid-flight IS retried once on a new client', async () => {
    const clients: MortalClient[] = [];
    const runner = new AgentMcpRunner({
      command: 'unused',
      clientFactory: () => {
        const c = new MortalClient(clients.length, () => ok({ status: 'completed' }));
        if (clients.length === 0) {
          c.callTool = async (params) => {
            c.calls.push(params.name);
            c.kill();
            throw new McpError(ErrorCode.ConnectionClosed, 'Connection closed');
          };
        }
        clients.push(c);
        return c;
      },
    });

    await expect(runner.callTool('result', { task_id: 't' })).resolves.toEqual({ status: 'completed' });

    expect(clients).toHaveLength(2);
    expect(clients[1]!.calls).toEqual(['result']);
  });

  it.each(['task', 'tasks_batch', 'agent_create', 'agent_update', 'agent_delete', 'agent', 'task_cancel', 'task_resume'])(
    '1938474d AC3: the state-changing tool %s is never re-sent after a mid-flight death',
    async (tool) => {
      const clients: MortalClient[] = [];
      const runner = new AgentMcpRunner({
        command: 'unused',
        clientFactory: () => {
          const c = new MortalClient(clients.length, () => ok({}));
          if (clients.length === 0) {
            c.callTool = async (params) => {
              c.calls.push(params.name);
              c.kill();
              throw new McpError(ErrorCode.ConnectionClosed, 'Connection closed');
            };
          }
          clients.push(c);
          return c;
        },
      });

      await expect(runner.callTool(tool, {})).rejects.toBeInstanceOf(AgentMcpUnavailableError);

      expect(clients.flatMap((c) => c.calls).filter((n) => n === tool)).toHaveLength(1);
    },
  );
});

describe('1938474d: failures that are not a dead transport never reconnect', () => {
  it('1938474d: an agent-mcp tool error (isError) is an AgentMcpToolError and spawns nothing', async () => {
    const { runner, clients } = harness(() => ({
      isError: true,
      content: [{ type: 'text', text: '[AGENT_NOT_FOUND] no such agent' }],
    }));

    await expect(runner.callTool('agent_read', { name: 'x' })).rejects.toBeInstanceOf(AgentMcpToolError);
    expect(clients).toHaveLength(1);
  });

  it('1938474d: a request timeout is rethrown as-is and does not drop the live client', async () => {
    const timeout = new McpError(ErrorCode.RequestTimeout, 'Request timed out');
    const { runner, clients } = harness(() => {
      throw timeout;
    });

    await expect(runner.callTool('result', { task_id: 't' })).rejects.toBe(timeout);
    expect(clients).toHaveLength(1);
    expect(clients[0]!.closed).toBe(0);
  });

  it('1938474d: close() after a death resets the runner so a later call connects fresh', async () => {
    const { runner, clients } = harness(() => ok({}));
    await runner.callTool('agent_read', {});
    clients[0]!.kill();

    await runner.close();
    await runner.callTool('agent_read', {});

    expect(clients).toHaveLength(2);
  });
});
