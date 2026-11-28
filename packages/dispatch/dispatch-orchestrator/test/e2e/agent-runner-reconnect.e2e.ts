// guards: AgentMcpRunner keeps a dead agent-mcp child forever so every later call in a long-lived session or multi-cycle run fails, or reconnects without bound, or re-fires an in-flight task (a duplicated billed call)
// tier: P
// cites: backlog 1938474d AC1, AC2, AC3 (e2e half; the unit half is test/unit/agent-runner-reconnect.spec.ts); lane from 786005c1 / 8a00b338
// gap: This cannot be observed at tier S because the property under test is what the real MCP SDK stdio client does when a real agent-mcp child is killed (its exit event, its closed transport, the exit code and stderr of a child that fails to start) and what the real server persists across the restart (one task row in the shared store); a fake client only reports what the test scripts.
// tags: regression:1938474d
// teeth: before the fix (child exit reported, no reconnect logic) `npx nx run dispatch-orchestrator:e2e -- agent-runner-reconnect` exited 1 with 3 failed, the AC1 second call rejecting with `Error: Not connected`; with 'task' added to READ_ONLY_TOOLS the synchronous-task AC3 case fails (the re-sent task blocks on the held model response until the vitest timeout).
//
// agent-runner-reconnect.e2e.ts - 1938474d. The REAL built agent-mcp, killed under a live AgentMcpRunner.
//
// Each test runs the runner's default client factory (real @modelcontextprotocol/sdk stdio Client) against the
// BUILT agent-mcp entry (`entrypoint/agent-mcp/dist/src/index.js`) in an isolated cwd with a fake HOME and its own
// database. The model is the shared loopback fixture (entrypoint/agent-mcp/test/helpers/loopback-anthropic.ts);
// nothing leaves the machine and no key is real.
//
// Waiting is by event only: the child's exit is the runner's `onChildExit` event, the model request is the
// loopback's `waitForMessageRequests`, and every call is an awaited MCP request. There is no sleep.
//
//   AC1  Kill the child with SIGKILL, wait on its exit event, then call again: the call succeeds on a NEW process
//        (different pid), and the agent created before the kill is still readable, so the new spawn used the same
//        env and store (state not split).
//   AC2  After the first connect, a `.env` in the cwd (`ADHD_AGENT_QUEUE_CONCURRENCY=0`, below the key's
//        minimum) makes the NEXT spawn fail its config validation (agent-mcp loads `<cwd>/.env` at import).
//        Kill, wait on exit, call again: the call rejects with a typed AgentMcpUnavailableError carrying the
//        failed child's non-zero exit code and the stderr tail naming the config key, inside the test's bounded
//        timeout. It does not hang and does not reconnect again.
//   AC3  Two in-flight cases, each with its model request held open by the loopback latch when the child is
//        killed. (a) A background task: after the reconnect the runner polls it and does NOT re-fire it. (b) A
//        synchronous `task` call awaiting the model: it is NOT re-sent either, it surfaces as a typed error with
//        `callMayHaveExecuted`, and the next call reconnects on its own. Both end with exactly one task row in
//        the shared store and exactly one model request (the counts are asserted, not assumed: a runner that
//        re-sent the `task` would make the model see two).
//
// Not env-gated (ADR-0009 e2e lane). Fails loudly if the built agent-mcp entry is missing; it never skips.

import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

// The shared loopback model and the guarded scratch teardown live in agent-mcp's test/helpers (not exported
// from a package); reuse them by path, as web-fetch-curl.e2e.ts does for the native-tooling harness.
/* eslint-disable @nx/enforce-module-boundaries */
import {
  SEED_MODEL_ID,
  startLoopbackAnthropic,
  type LoopbackAnthropic,
} from '../../../../../entrypoint/agent-mcp/test/helpers/loopback-anthropic.js';
import { removeScratch } from '../../../../../entrypoint/agent-mcp/test/helpers/remove-scratch.js';
/* eslint-enable @nx/enforce-module-boundaries */
import {
  AgentMcpRunner,
  AgentMcpUnavailableError,
  type ChildExitInfo,
} from '../../src/lib/agent-runner.js';
import { makeUnit } from '../helpers/fixtures.js';

const PKG_ROOT = path.resolve(__dirname, '..', '..');
const REPO_ROOT = path.resolve(PKG_ROOT, '..', '..', '..');
const AGENT_MCP_ENTRY = path.join(REPO_ROOT, 'entrypoint', 'agent-mcp', 'dist', 'src', 'index.js');
const SCRATCH_ROOT = path.join(REPO_ROOT, 'tmp', 'dispatch-orchestrator');

const AGENT_NAME = 'reconnect-agent';
const AMBIENT_PREFIXES = ['ADHD_AGENT_', 'ANTHROPIC_'];

let loopback: LoopbackAnthropic;
let runDir: string;
let cwd: string;
let dbPath: string;
let runner: AgentMcpRunner;
let exits: ChildExitInfo[];
let exitWaiters: Array<(info: ChildExitInfo) => void>;
const savedEnv = new Map<string, string | undefined>();

/** Resolves with the next child exit the runner reports (immediately if one already arrived unconsumed). */
function nextExit(): Promise<ChildExitInfo> {
  return new Promise((resolve) => exitWaiters.push(resolve));
}

function makeRunner(): AgentMcpRunner {
  return new AgentMcpRunner({
    command: process.execPath,
    args: [AGENT_MCP_ENTRY],
    cwd,
    env: {
      HOME: path.join(runDir, 'home'),
      ADHD_AGENT_DATABASE_PATH: dbPath,
      ADHD_AGENT_TRANSPORT: 'stdio',
      ADHD_AGENT_SSE_ENABLED: 'false',
      ADHD_AGENT_ANTHROPIC_BASE_URL: loopback.origin,
      ADHD_AGENT_ANTHROPIC_SECRET: 'sk-ant-api-reconnect-e2e', // pragma: allowlist secret - synthetic loopback value
      ADHD_AGENT_PRICING_FEED_URL: loopback.priceFeedUrl,
    },
    nativeTooling: { fs: false, shell: false, dispatch: false },
    onChildExit: (info) => {
      exits.push(info);
      const waiter = exitWaiters.shift();
      if (waiter) waiter(info);
    },
  });
}

function agentUnit(overrides: Parameters<typeof makeUnit>[0] = {}) {
  return makeUnit({
    agent_name: AGENT_NAME,
    provider: { providerType: 'anthropic', modelRef: SEED_MODEL_ID, env: { secret: 'ADHD_AGENT_ANTHROPIC_SECRET' } },
    systemPrompt: 'You are a test agent.',
    ...overrides,
  });
}

/** Kills the runner's current child with SIGKILL and resolves with the exit event the runner reports. */
async function killChild(): Promise<{ pid: number; exit: ChildExitInfo }> {
  const pid = runner.childPid;
  if (pid === undefined) throw new Error('reconnect e2e: the runner has no live child to kill');
  const exited = nextExit();
  process.kill(pid, 'SIGKILL');
  return { pid, exit: await exited };
}

beforeAll(async () => {
  expect(
    fs.existsSync(AGENT_MCP_ENTRY),
    `expected built agent-mcp at ${AGENT_MCP_ENTRY}; run "npx nx build agent-mcp" first`,
  ).toBe(true);
  // The runner's default factory merges the ambient process env into the child's: strip anything that could
  // reroute the model or the store, and restore it afterwards.
  for (const key of Object.keys(process.env)) {
    if (AMBIENT_PREFIXES.some((p) => key.startsWith(p))) {
      savedEnv.set(key, process.env[key]);
      delete process.env[key];
    }
  }
  loopback = await startLoopbackAnthropic();
});

afterAll(async () => {
  await loopback?.close();
  for (const [key, value] of savedEnv) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

beforeEach(() => {
  fs.mkdirSync(SCRATCH_ROOT, { recursive: true });
  runDir = fs.mkdtempSync(path.join(SCRATCH_ROOT, 'reconnect-'));
  cwd = path.join(runDir, 'cwd');
  fs.mkdirSync(cwd);
  fs.mkdirSync(path.join(runDir, 'home'));
  dbPath = path.join(runDir, 'agents.db');
  exits = [];
  exitWaiters = [];
  runner = makeRunner();
});

afterEach(async () => {
  // close() resolves once the SDK has seen the child's process close, so no child is still writing here.
  await runner.close();
  removeScratch(runDir, SCRATCH_ROOT);
});

describe('1938474d AC1: the next call after the child dies reconnects once and succeeds', () => {
  it('1938474d AC1: SIGKILL the child, wait on its exit event, and the next call succeeds on a NEW process against the SAME store', async () => {
    await runner.ensureAgent(agentUnit());
    const firstPid = runner.childPid;
    expect(firstPid).toBeTypeOf('number');

    const killed = await killChild();
    expect(killed.pid).toBe(firstPid);
    expect(killed.exit.signal).toBe('SIGKILL');
    expect(exits).toHaveLength(1);

    // The call that used to fail with `MCP error -32000: Connection closed` now reconnects and succeeds.
    const read = await runner.callTool<{ name: string }>('agent_read', { name: AGENT_NAME });

    expect(read.name).toBe(AGENT_NAME);
    expect(runner.childPid).toBeTypeOf('number');
    expect(runner.childPid).not.toBe(firstPid);
    // Same env and stores: the agent created through the FIRST child is what the second child serves.
    const sqlite = new Database(dbPath, { readonly: true });
    try {
      const rows = sqlite.prepare('SELECT COUNT(*) AS n FROM agents').get() as { n: number };
      expect(rows.n).toBe(1);
    } finally {
      sqlite.close();
    }
  }, 60_000);
});

describe('1938474d AC2: a second consecutive failure is a typed AgentMcpUnavailableError, bounded', () => {
  it('1938474d AC2: the respawned child fails to start -> AgentMcpUnavailableError with its exit code and stderr tail, after ONE reconnect', async () => {
    await runner.ensureAgent(agentUnit());
    await killChild();
    // From now on a new spawn reads this `.env` at import and fails config validation (real child, real exit).
    fs.writeFileSync(path.join(cwd, '.env'), 'ADHD_AGENT_QUEUE_CONCURRENCY=0\n');

    const failure = await runner.callTool('agent_read', { name: AGENT_NAME }).then(
      () => undefined,
      (e: unknown) => e,
    );

    expect(failure).toBeInstanceOf(AgentMcpUnavailableError);
    const err = failure as AgentMcpUnavailableError;
    expect(err.tool).toBe('agent_read');
    expect(err.exitCode).toBeTypeOf('number');
    expect(err.exitCode).not.toBe(0);
    expect(err.stderrTail).toContain('queue.concurrency');
    // The kill was exit #1; the failed respawn was exit #2; there was no third spawn.
    expect(exits).toHaveLength(2);
    expect(exits[1]!.exitCode).toBe(err.exitCode);

    // Not wedged: once the config is fixed the next call reconnects and succeeds.
    fs.rmSync(path.join(cwd, '.env'));
    const read = await runner.callTool<{ name: string }>('agent_read', { name: AGENT_NAME });
    expect(read.name).toBe(AGENT_NAME);
  }, 60_000);
});

describe('1938474d AC3: an in-flight background task is not re-fired by the reconnect', () => {
  it('1938474d AC3: kill the child while a task is mid-model-call; after the reconnect the store holds exactly ONE task row and the model saw exactly ONE request', async () => {
    await runner.ensureAgent(agentUnit());
    const { session_id } = await runner.callTool<{ session_id: string }>('agent', { name: AGENT_NAME });

    // The latch holds the model response open, so the task is genuinely in flight when the child dies.
    const latch = loopback.hold();
    const requestsBefore = loopback.messageRequestCount();
    const { taskId } = await runner.fire(agentUnit({ session_id, prompt: 'work that must run exactly once' }));
    await loopback.waitForMessageRequests(requestsBefore + 1);

    const firstPid = runner.childPid;
    await killChild();

    // The reconnect: the next call spawns a new child and reads the task back. It must not run it again.
    const polled = await runner.poll(taskId);
    expect(typeof polled.status).toBe('string');
    expect(runner.childPid).not.toBe(firstPid);
    latch.release();
    // One more round trip to the new child, so anything it was going to re-run on startup has had its chance.
    await runner.poll(taskId);

    expect(loopback.messageRequestCount() - requestsBefore).toBe(1);
    const sqlite = new Database(dbPath, { readonly: true });
    try {
      const rows = sqlite.prepare('SELECT COUNT(*) AS n FROM tasks').get() as { n: number };
      expect(rows.n).toBe(1);
    } finally {
      sqlite.close();
    }
  }, 60_000);

  it('1938474d AC3: a synchronous `task` call that dies mid-flight is NOT re-sent: typed error, then ONE model request and ONE task row after the next call reconnects', async () => {
    await runner.ensureAgent(agentUnit());

    const latch = loopback.hold();
    const requestsBefore = loopback.messageRequestCount();
    // Session-less `task` is synchronous: the call is awaiting the model when the child dies.
    const inFlight = runner
      .callTool('task', { agent_name: AGENT_NAME, prompt: 'billed work that must run exactly once' })
      .then(
        () => undefined,
        (e: unknown) => e,
      );
    await loopback.waitForMessageRequests(requestsBefore + 1);
    await killChild();

    const failure = await inFlight;
    expect(failure).toBeInstanceOf(AgentMcpUnavailableError);
    expect((failure as AgentMcpUnavailableError).tool).toBe('task');
    expect((failure as AgentMcpUnavailableError).callMayHaveExecuted).toBe(true);

    // The next call reconnects on its own; nothing re-sends the task.
    const read = await runner.callTool<{ name: string }>('agent_read', { name: AGENT_NAME });
    expect(read.name).toBe(AGENT_NAME);
    latch.release();
    await runner.callTool('agent_read', { name: AGENT_NAME });

    expect(loopback.messageRequestCount() - requestsBefore).toBe(1);
    const sqlite = new Database(dbPath, { readonly: true });
    try {
      const rows = sqlite.prepare('SELECT COUNT(*) AS n FROM tasks').get() as { n: number };
      expect(rows.n).toBe(1);
    } finally {
      sqlite.close();
    }
  }, 60_000);
});
