import type { ChildProcess } from 'node:child_process';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { ErrorCode } from '@modelcontextprotocol/sdk/types.js';
import type { DispatchUnit, PartialBinding } from '@adhd/dispatch-base-spec';

// ---------------------------------------------------------------------------
// ── WIRE-MIRROR TYPES ────────────────────────────────────────────────────────
//
// IDispatchAgentRunner talks to agent-mcp the way a real MCP host does: a
// client over stdio JSON-RPC, calling published tools and reading back JSON
// text content (see packages/ai/agent-mcp/README.md "Tool reference" and
// packages/ai/agent-mcp/src/server.ts toMcpContent/toMcpErrorContent). The
// types below mirror the wire shapes documented in agent-mcp's
// src/validation/{task,usage}.ts. They are declared locally — never imported
// from @adhd/agent-mcp or @adhd/agent-base-types — because this package
// crosses agent-mcp as an external MCP server over the wire, not as a
// TypeScript dependency. That is the same boundary any other MCP host has.
// ---------------------------------------------------------------------------

/**
 * Task status vocabulary returned by `IDispatchAgentRunner.poll()`. Mirrors
 * agent-mcp's `taskStatusSchema` (packages/ai/agent-mcp/src/validation/task.ts).
 * agent-mcp is the only backend implementing this seam today, but the
 * `IDispatchAgentRunner` interface itself is backend-agnostic.
 */
export type DispatchTaskStatus =
  | 'pending'
  | 'running'
  | 'completed'
  | 'failed'
  | 'cancelled'
  | 'waiting'
  | 'awaiting_input';

/** Mirrors agent-mcp's `UsageSummary` (src/validation/usage.ts). */
export interface DispatchUsageSummary {
  inputTokens: number;
  outputTokens: number;
  modelCalls: number;
  toolCallCount: number;
  latencyMs: number;
  stopReason?: string;
}

/**
 * Mirrors agent-mcp's `TaskUsageReport` (src/validation/usage.ts:84-108).
 * agent-mcp exposes ONLY this aggregate shape on its MCP surface — `direct`
 * is this task's own model calls, `subtree` includes delegated sub-tasks.
 * Per-turn usage breakdown does not exist on the wire and must not be
 * assumed (dag.json milestones["agent-runner"] description; see also
 * docs/plan/dispatch-completion/superseded/dispatch-production/contexts/tests-real-e2e.md).
 */
export interface DispatchUsageReport {
  direct: DispatchUsageSummary;
  subtree: DispatchUsageSummary;
  taskCount: number;
}

/**
 * The synthesized single-entry turns[] record described by the agent-runner
 * milestone (docs/plan/dispatch-completion/superseded/dispatch-production/dag.json, operation
 * agent-runner.1): `{ input_tokens, output_tokens, model_calls }`.
 *
 * NOTE — deliberately NOT `@adhd/dispatch-base-spec`'s `Turn` type: `Turn`
 * (packages/dispatch/dispatch-spec/src/lib/types.ts) has `turn`/`t` fields
 * and carries no `model_calls`, so it cannot literally hold this shape.
 * Reconciling a `SynthesizedTurn` into a real `Turn` for
 * `DispatchLogEntry.turns` (assigning a `turn` index + `t` timestamp, and
 * deciding whether/where `model_calls` is retained) is out of scope for this
 * seam — dispatch-spec is off-limits for this milestone — and is owned by
 * whichever milestone actually constructs `DispatchLogEntry` entries
 * (orchestrator-core). Flagged as a real dag-description / type-spec gap in
 * the agent-runner milestone completion report.
 */
export interface SynthesizedTurn {
  input_tokens: number;
  output_tokens: number;
  model_calls: number;
}

/**
 * Maps a task's `TaskUsageReport.direct` into a single synthesized turns[]
 * entry. agent-mcp exposes ONLY aggregate usage on its MCP surface — a task
 * that made N real model calls still collapses into exactly ONE entry here,
 * never N (per-turn breakdown is not available; see `DispatchUsageReport`
 * doc comment above).
 *
 * Returns `[]` when `report` is `undefined` — the task recorded zero model
 * calls (still running, or cancelled/failed before its first model call).
 */
export function usageToTurns(
  report: DispatchUsageReport | undefined
): SynthesizedTurn[] {
  if (!report) return [];
  const { direct } = report;
  return [
    {
      input_tokens: direct.inputTokens,
      output_tokens: direct.outputTokens,
      model_calls: direct.modelCalls,
    },
  ];
}

/**
 * One row of agent-mcp's `usage_query` tool response at `grain: 'turn'`
 * (DEBT-DISPATCH-026), narrowed to exactly the fields `reconcileTurns()`
 * needs in `orchestrator.ts`. Mirrors `UsageRow`
 * (`packages/agent/agent-engine-orchestrator/src/validation/usage.ts`) — the
 * REAL base-unit truth `usageQueryByGrain` computes from real `task_events`
 * rows, one row per `MODEL_RESPONSE` event, `call_index` 1-based in call
 * order. Distinct from `DispatchUsageReport` above, which is the aggregate
 * (`direct`/`subtree`) shape `poll()` surfaces — `RealUsageTurn` is the
 * per-call breakdown that shape collapses away.
 */
export interface RealUsageTurn {
  call_index: number;
  input_tokens: number;
  output_tokens: number;
  created_at: string;
}

// ---------------------------------------------------------------------------
// ── IDispatchAgentRunner ─────────────────────────────────────────────────────
//
// The seam between the dispatch system and its execution backend. See
// docs/plan/dispatch-completion/superseded/dispatch-production/dag.json milestones["agent-runner"] (superseded; retained as provenance).
// ---------------------------------------------------------------------------

export interface IDispatchAgentRunner {
  /**
   * Idempotently ensures `unit.agent_name` exists as an agent-mcp agent
   * definition: `agent_read` by name; on `AGENT_NOT_FOUND`, `agent_create` with
   * the runner's configured EXPLICIT `mcpServers` (memory-server + backlog) and
   * DECLARATIVE `nativeTooling` (`{fs?, shell?, dispatch?, hitl?}` — no resolved
   * cwd/root; ADR-0008 D4/D8). On reuse (the agent already exists) it performs
   * NO write: the stored definition is never mutated by resolution, and the
   * dispatching cwd is threaded to the spawned agent-mcp child instead (D9).
   *
   * When the runner is configured `createAgentsIfMissing:false` (backlog
   * f1dbd0f2), a miss throws `AGENT_NOT_FOUND` instead of creating — the mode
   * that makes a DAG naming a DELETED persona fail rather than silently run a
   * different (re-created, empty) agent.
   */
  ensureAgent(unit: DispatchUnit): Promise<void>;
  /**
   * Fires `unit.prompt` at `unit.agent_name` via agent-mcp's `task` tool.
   * Sessioned when `unit.session_id` is set (context carries across units that
   * share the session); ephemeral (session-less) otherwise — the pre-existing
   * default.
   */
  fire(unit: DispatchUnit): Promise<{ taskId: string }>;
  /**
   * Reads current task status, aggregate token usage, and — when the task is
   * not `completed` — the task's recorded `error` string. The `error` carries
   * the policy enforcement reason (e.g. `[DELEGATION_NOT_ALLOWED] ...`) that
   * agent-mcp persisted on the task, so `dispatch_log` can surface it
   * (backlog 4e829a08).
   */
  poll(
    taskId: string
  ): Promise<{
    status: DispatchTaskStatus;
    usage: DispatchUsageReport | undefined;
    error?: string;
    /**
     * Present only when `status === 'awaiting_input'`: agent-mcp's opaque HITL
     * `resumeToken` for the suspended task, read from the same `result` payload.
     * The orchestrator persists it on the dispatch_log entry's `suspension` so
     * `dispatch-cli status` can surface it (backlog 03145a46).
     */
    resumeToken?: string;
  }>;
  /** Cancels a pending/running/awaiting_input task. */
  cancel(taskId: string): Promise<void>;
  /**
   * Real per-turn usage query (DEBT-DISPATCH-026): agent-mcp's `usage_query`
   * tool with `grain: 'turn'`, filtered to this task, in call order. Distinct
   * from `poll()`'s aggregate `DispatchUsageReport` — this is the base-unit
   * truth `usageQueryByGrain` computes from real `task_events` rows.
   */
  queryTurns(taskId: string): Promise<RealUsageTurn[]>;
}

// ---------------------------------------------------------------------------
// ── AgentMcpRunner ───────────────────────────────────────────────────────────
// ---------------------------------------------------------------------------

/** A single MCP content block, as returned by `@modelcontextprotocol/sdk`'s `callTool`. */
export interface McpContentBlock {
  type: string;
  text?: string;
  [key: string]: unknown;
}

/** The subset of `CallToolResult` this runner reads. */
export interface McpCallToolResult {
  content?: McpContentBlock[];
  isError?: boolean;
  [key: string]: unknown;
}

/**
 * How an agent-mcp child ended: reported by the client's `onExit` hook and carried on
 * {@link AgentMcpUnavailableError} (backlog 1938474d). `exitCode` is `null` when the child was
 * killed by a signal (then `signal` names it) or when the client cannot observe it; `stderrTail`
 * is the bounded tail of the child's stderr, `''` when none was captured.
 */
export interface ChildExitInfo {
  exitCode: number | null;
  signal: string | null;
  stderrTail: string;
}

/**
 * The minimal slice of `@modelcontextprotocol/sdk`'s `Client` that
 * `AgentMcpRunner` depends on. Declared locally (rather than depending on the
 * SDK's own `Client` type directly) so tests can inject a fake implementation
 * — see `src/test/helpers/fake-mcp-client.ts` — that exercises the same
 * request/response parsing path as production without spawning a real
 * subprocess.
 */
export interface IMcpToolClient {
  connect(): Promise<void>;
  /**
   * `options.timeout` overrides the MCP SDK's per-request timeout
   * (`@modelcontextprotocol/sdk`'s 60s `DEFAULT_REQUEST_TIMEOUT_MSEC`) for this
   * one call. `AgentMcpRunner` passes its configured `requestTimeoutMs` here so
   * the MCP request budget can never be shorter than a dispatch's poll budget —
   * the "60s MCP abort vs 300s/10min poll" mismatch that used to abort a
   * long-running synchronous `task` call (`-32001`). Optional, so an injected
   * fake that ignores it (and the SDK default when unset) stay byte-identical.
   */
  callTool(
    params: {
      name: string;
      arguments?: Record<string, unknown>;
    },
    options?: { timeout?: number }
  ): Promise<McpCallToolResult>;
  close(): Promise<void>;
  /**
   * Optional liveness hook (backlog 1938474d). Registers a listener fired once when the underlying
   * child exits or the transport closes, with how it ended. The runner registers one on every client
   * it creates, so a dead child is dropped and the NEXT call spawns a fresh one. A client without
   * this hook (an injected fake) is only ever detected dead through a call rejecting as a closed
   * transport.
   */
  onExit?(listener: (info: ChildExitInfo) => void): void;
  /** Optional: the child's pid (diagnostics; tests use it to kill the child). */
  readonly pid?: number | undefined;
}

/**
 * Error thrown by `AgentMcpRunner` when an agent-mcp tool call returns
 * `isError: true`. `code` is the agent-mcp error code (e.g.
 * `AGENT_NOT_FOUND`, `TASK_NOT_CANCELLABLE`) parsed out of the `[CODE]
 * message` text agent-mcp's `toMcpErrorContent` produces
 * (packages/ai/agent-mcp/src/server.ts). `code` is `'UNKNOWN'` when the
 * error text doesn't match that convention.
 */
export class AgentMcpToolError extends Error {
  constructor(
    public readonly code: string,
    message: string
  ) {
    super(message);
    this.name = 'AgentMcpToolError';
  }
}

/**
 * Thrown when the agent-mcp child cannot serve a call and one reconnect did not fix it (backlog
 * 1938474d): the reconnect failed, a retried read died again, or a state-changing call died
 * mid-flight and was deliberately not re-sent. Carries the child's exit code and the tail of its
 * stderr so the operator sees why without hunting for logs. It is raised after at most ONE
 * reconnect, never a loop and never a hang.
 */
export class AgentMcpUnavailableError extends Error {
  constructor(
    message: string,
    /** The tool the failed call named. */
    public readonly tool: string,
    /** Exit code of the child that ended, or `null` (signal, or not observable). */
    public readonly exitCode: number | null,
    public readonly signal: string | null,
    /** Bounded tail of the child's stderr; `''` when none was captured. */
    public readonly stderrTail: string,
    /**
     * `true` when the call may already have executed in the child (it died mid-flight) and was NOT
     * re-sent, so the caller must check the outcome instead of blindly retrying. `false` when the
     * call never reached a live child.
     */
    public readonly callMayHaveExecuted: boolean,
    /** The underlying rejection (the SDK's closed-transport error, or the connect failure). */
    public readonly cause?: unknown
  ) {
    super(message);
    this.name = 'AgentMcpUnavailableError';
  }
}

const ERROR_CODE_PATTERN = /^\[([A-Z_]+)\]\s*([\s\S]*)$/;

/**
 * Mirrors agent-mcp's real, wire-level provider payload accepted by
 * `agent_create`/`agent_update` (`providerConfigSchema`, a discriminated
 * union of exactly `'anthropic' | 'openai' | 'claudecli'` —
 * packages/agent/agent-engine-orchestrator/src/validation/agent.ts). These
 * are the SAME 3 values `@adhd/dispatch-base-spec`'s `ProviderType`/
 * `PartialBinding.providerType` already restrict `DispatchUnit.provider` to
 * (types.ts:84) — DeepSeek is not a 4th type on either side: it dispatches as
 * `type: 'openai'` with a DeepSeek `model`/`baseURL`, exactly matching the
 * real production `typescript-deepseek` agent definition. `@adhd/agent-mcp`
 * resolves the operational store from the canonical namespaced location
 * `<HOME>/.adhd/agent-mcp/production/data/agents.db` (or an explicit
 * `ADHD_AGENT_DATABASE_PATH` override): `{type:'openai',
 * model:'deepseek-v4-flash', baseURL:'https://api.deepseek.com/v1',
 * env:{secret:'ADHD_AGENT_DEEPSEEK_SECRET'}}`.
 */
export interface McpAgentProviderConfig {
  type: 'anthropic' | 'openai' | 'claudecli';
  model?: string;
  env?: { secret: string };
  baseURL?: string;
  timeoutMs?: number;
  retryConfig?: { retries: number; minTimeout: number; maxTimeout: number; factor: number };
}

/**
 * Maps `DispatchUnit.provider` (the shared camelCase `PartialBinding` — the
 * same shape every layer uses since D-G(1)) onto the wire `provider` payload
 * agent-mcp's `agent_create` accepts today. The only renames are
 * `providerType -> type` and `modelRef -> model`; there is no snake_case
 * translation any more (that parallel representation is retired).
 *
 * `null` / no `providerType` (no provider configured) maps to `undefined`: the
 * `agent_create` payload then OMITS `provider` and agent-mcp stores a
 * provider-less agent (D-G(2): `AgentDefinition.provider` is optional). There is
 * no implicit `claudecli` default any more — an unbound task resolves its
 * provider from the session / host-default tiers and otherwise fails closed with
 * `NO_PROVIDER_SELECTED`.
 *
 * The rename to the legacy wire spelling stays because agent-mcp's stored
 * agent definition still carries `{type, model}` (the agent tier is read as a
 * binding by `providerConfigToBinding` in agent-engine-orchestrator).
 */
export function bindingToAgentCreateProvider(
  binding: PartialBinding | null
): McpAgentProviderConfig | undefined {
  if (!binding?.providerType) return undefined;

  if (binding.providerType === 'claudecli') {
    const config: McpAgentProviderConfig = { type: 'claudecli' };
    if (binding.modelRef) config.model = binding.modelRef;
    if (binding.timeoutMs) config.timeoutMs = binding.timeoutMs;
    return config;
  }

  // 'anthropic' | 'openai' — DeepSeek and any other OpenAI-compatible
  // endpoint dispatch through 'openai' + modelRef/baseURL.
  const config: McpAgentProviderConfig = { type: binding.providerType };
  if (binding.modelRef) config.model = binding.modelRef;
  if (binding.baseURL) config.baseURL = binding.baseURL;
  if (binding.env?.secret) config.env = { secret: binding.env.secret };
  if (binding.timeoutMs) config.timeoutMs = binding.timeoutMs;
  if (binding.retryConfig) config.retryConfig = { ...binding.retryConfig };
  return config;
}

/**
 * Declarative `AgentDefinition.nativeTooling` wire shape (ADR-0008 D3). Declared
 * locally for the same reason every other wire shape in this file is: the runner
 * crosses agent-mcp as an external MCP server over the wire, not as a TypeScript
 * dependency, so it never imports agent-mcp / agent-base-types. Stored verbatim
 * on `agent_create`; agent-mcp validates and resolves it at task time.
 */
export type NativeToolingWire = Record<string, unknown>;

export interface AgentMcpRunnerConfig {
  /**
   * Command used to spawn the agent-mcp MCP server (e.g. `"node"` or
   * `"npx"`). Required — no default is baked in here, so no filesystem path
   * or package spec is hardcoded in this seam; the caller supplies whatever
   * is correct for its environment (a `dist/index.js` path in dev, `npx -y
   * @adhd/agent-mcp` in prod, per packages/ai/agent-mcp/README.md Quickstart).
   */
  command: string;
  /** Args passed to `command` (e.g. `["dist/packages/ai/agent-mcp/src/index.js"]`). */
  args?: string[];
  /**
   * Working directory for the spawned server. Defaults to the parent's cwd.
   * Set this for hermetic tests: agent-mcp's `loadEnvHierarchy()` loads
   * `<cwd>/.env` (and `<cwd>/.adhd/.env`) with `override:true` at import time,
   * so a repo-root `.env` would otherwise override an explicit
   * `ADHD_AGENT_DATABASE_PATH` and make the child open a different store.
   */
  cwd?: string;
  /** Extra environment variables merged over the current process env for the spawned server. */
  env?: Record<string, string>;
  /**
   * Produces the MCP client used for every tool call. Defaults to a real
   * `@modelcontextprotocol/sdk` stdio `Client` wired to `command`/`args`/`env`.
   * Tests inject a fake here to exercise the real request/response parsing
   * path without spawning a subprocess — the real-seam live proof (a real
   * agent-mcp process + a real model) is owned by the tests-real-e2e
   * milestone, not this one.
   */
  clientFactory?: () => IMcpToolClient;
  /**
   * Default `mcpServers` sent on `agent_create` (backlog daafe2d3) — the
   * EXPLICIT half ONLY (memory-server + backlog), never a resolved native
   * toolset. When set, every agent this runner CREATES is born with these
   * servers so a dispatched agent can recall prior findings (memory-server) and
   * read/write backlog items (backlog) without a per-DAG opt-in. Wire-shaped
   * (transport-discriminated), the same JSON `agent_create` accepts. Omitted
   * ⇒ `{}` (the pre-fix behavior). The host supplies the concrete,
   * environment-appropriate entries. These entries are DECLARATIVE (no
   * dispatching cwd / absolute root) and WIN over `nativeTooling` for a shared
   * key (ADR-0008 D1).
   */
  defaultMcpServers?: Record<string, Record<string, unknown>>;
  /**
   * No-auto-create mode (backlog f1dbd0f2). `true` (default) preserves the
   * pre-existing behavior: `ensureAgent` `agent_create`s an agent that is
   * `AGENT_NOT_FOUND`. `false` makes a DAG-named agent that is missing an
   * ERROR (`AGENT_NOT_FOUND`, no create) — so a milestone naming a persona
   * that was imported then `agent_delete`d fails the run instead of being
   * silently re-created with an empty/default systemPrompt.
   *
   * The production dispatch host sets `false` (a DAG's `agent` field names an
   * agent the operator owns); callers that intentionally mint a synthetic
   * agent (e.g. `dispatch-cli calibrate`'s null-task agent) opt back in with
   * `true`.
   */
  createAgentsIfMissing?: boolean;
  /**
   * Per-call MCP request timeout, ms (default: unset — the SDK's own 60s
   * `DEFAULT_REQUEST_TIMEOUT_MSEC`). The dispatch host sets this to its
   * orchestrator poll budget so a synchronous `task` call can never be aborted
   * by the MCP client before the poll deadline it is paired with — the
   * "60s MCP abort vs Ns poll" mismatch. Ignored when a `clientFactory` is
   * injected (the fake client decides its own timing).
   */
  requestTimeoutMs?: number;
  /**
   * Declarative `AgentDefinition.nativeTooling` (ADR-0008 D1/D3) stored verbatim
   * on every agent this runner CREATES. It carries ONLY the declarative config
   * (`{fs?, shell?, dispatch?, hitl?}` — `true`/`false`/an override object/a
   * custom server), NEVER a resolved fs/shell root: resolution happens at TASK
   * time in the spawned agent-mcp child, against that child's cwd (D4/D8).
   *
   * Wire-shaped, declared locally (this package crosses agent-mcp as an external
   * MCP server, so it never imports `@adhd/agent-base-types`; see the wire-mirror
   * note at the top of this file). Omitted ⇒ no `nativeTooling` key is sent, and
   * agent-mcp applies its standardized defaults (D1/D8).
   */
  nativeTooling?: NativeToolingWire;
  /**
   * Called once per agent-mcp child that ends (crash, kill, or transport close) with how it ended
   * (backlog 1938474d). Not called for the deliberate `close()` of the runner. Lets a host log the
   * exit or react to it; it is also the event a test waits on instead of sleeping.
   */
  onChildExit?: (info: ChildExitInfo) => void;
}

/** Internal: a client's connect failed. Carries the client so its recorded exit can be read. */
class ConnectFailure extends Error {
  constructor(
    readonly client: IMcpToolClient,
    readonly cause: unknown
  ) {
    super(cause instanceof Error ? cause.message : String(cause));
    this.name = 'ConnectFailure';
  }
}

/**
 * agent-mcp tools that only READ, so a call that died mid-flight is safe to send again on a fresh
 * child (backlog 1938474d). Every other tool may have executed before the child died (a `task` is a
 * billed model call) and is never re-sent.
 */
const READ_ONLY_TOOLS: ReadonlySet<string> = new Set([
  'agent_read',
  'agent_list',
  'result',
  'task_list',
  'task_events',
  'usage_query',
  'session_list',
  'pricing_history',
  'guide',
]);

/** Node errno codes a write to a dead child's stdin raises. */
const CLOSED_TRANSPORT_ERRNO: ReadonlySet<string> = new Set([
  'EPIPE',
  'ERR_STREAM_DESTROYED',
  'ERR_STREAM_WRITE_AFTER_END',
]);

/** Bytes of the child's stderr kept for {@link ChildExitInfo.stderrTail} (the most recent ones). */
export const STDERR_TAIL_BYTES = 4096;

/** Keeps the last `limit` bytes pushed into it. */
function createTailBuffer(limit: number): { push(chunk: Buffer): void; text(): string } {
  let kept = Buffer.alloc(0);
  return {
    push(chunk) {
      kept = Buffer.concat([kept, chunk]);
      if (kept.length > limit) kept = kept.subarray(kept.length - limit);
    },
    // A cut multi-byte character at the start of the window decodes to U+FFFD; drop it.
    text: () => kept.toString('utf8').replace(/^\uFFFD+/, ''),
  };
}

function defaultClientFactory(
  config: Pick<AgentMcpRunnerConfig, 'command' | 'args' | 'env' | 'cwd'>
): () => IMcpToolClient {
  return () => {
    const transport = new StdioClientTransport({
      command: config.command,
      args: config.args ?? [],
      env: { ...process.env, ...config.env } as Record<string, string>,
      ...(config.cwd !== undefined ? { cwd: config.cwd } : {}),
      // Piped (not inherited) so the tail of the child's stderr can ride on AgentMcpUnavailableError
      // (backlog 1938474d). The stream is re-emitted on this process's stderr, so the operator still sees it.
      stderr: 'pipe',
    });
    const stderrTail = createTailBuffer(STDERR_TAIL_BYTES);
    transport.stderr?.on('data', (chunk: Buffer) => {
      stderrTail.push(chunk);
      process.stderr.write(chunk);
    });
    const client = new Client(
      { name: 'dispatch-orchestrator', version: '0.0.1' },
      { capabilities: {} }
    );

    // Child-exit observation (backlog 1938474d). The SDK reports a closed transport but not the exit code,
    // so the exit is read from the child process handle the transport keeps privately. It is reachable
    // right after `client.connect()` is CALLED (the transport spawns synchronously), which is before the
    // child can die, so an exit during connect is observed too. When the handle is not reachable (an SDK
    // change), the closed-transport event is used instead and the exit code is reported as `null`.
    const listeners: Array<(info: ChildExitInfo) => void> = [];
    let exit: ChildExitInfo | undefined;
    let closedByRunner = false;
    const fireExit = (exitCode: number | null, signal: string | null): void => {
      if (exit !== undefined || closedByRunner) return;
      exit = { exitCode, signal, stderrTail: stderrTail.text() };
      for (const l of listeners) l(exit);
    };
    const watchChild = (): void => {
      const child = (transport as unknown as { _process?: ChildProcess })._process;
      if (child && typeof child.once === 'function') {
        child.once('close', (code, signal) => fireExit(code, signal));
        return;
      }
      const sdkOnClose = transport.onclose;
      transport.onclose = () => {
        sdkOnClose?.();
        fireExit(null, null);
      };
    };

    return {
      connect: () => {
        const connecting = client.connect(transport);
        watchChild();
        return connecting;
      },
      callTool: (params, options) =>
        // `resultSchema` is intentionally `undefined` (the SDK's default) —
        // the runner parses the raw text content itself. `options` carries the
        // per-call timeout override (see IMcpToolClient.callTool).
        client.callTool(
          params,
          undefined,
          options
        ) as Promise<McpCallToolResult>,
      close: () => {
        closedByRunner = true;
        return client.close();
      },
      onExit: (listener) => {
        if (exit !== undefined) listener(exit);
        else listeners.push(listener);
      },
      get pid() {
        return transport.pid ?? undefined;
      },
    };
  };
}

/**
 * Real `IDispatchAgentRunner` implementation over agent-mcp's MCP tool
 * surface (`agent_read`, `agent_create`, `task`, `result`, `task_cancel`) —
 * see docs/plan/dispatch-completion/superseded/dispatch-production/dag.json milestones["agent-runner"] (superseded; retained as provenance) for
 * the full seam contract, and packages/ai/agent-mcp/README.md for the tool
 * reference this implementation was written against.
 */
export class AgentMcpRunner implements IDispatchAgentRunner {
  private readonly makeClient: () => IMcpToolClient;
  private readonly defaultMcpServers: Record<string, Record<string, unknown>>;
  private readonly nativeTooling: NativeToolingWire | undefined;
  private readonly createAgentsIfMissing: boolean;
  private readonly requestTimeoutMs: number | undefined;
  private readonly onChildExit: ((info: ChildExitInfo) => void) | undefined;
  /**
   * The cwd the spawned agent-mcp child runs in (ADR-0008 D4/D9). `undefined`
   * means the child inherits the parent process cwd. Read by tests/the host to
   * prove the dispatching cwd is threaded.
   */
  readonly cwd: string | undefined;
  private client: IMcpToolClient | null = null;
  private connecting: Promise<IMcpToolClient> | null = null;
  /** How each client's child ended, for every client whose `onExit` fired (backlog 1938474d). */
  private readonly exits = new WeakMap<IMcpToolClient, ChildExitInfo>();
  /** `true` once a client has been live: from then on a new spawn is a RECONNECT. */
  private everConnected = false;

  constructor(config: AgentMcpRunnerConfig) {
    this.makeClient = config.clientFactory ?? defaultClientFactory(config);
    this.defaultMcpServers = config.defaultMcpServers ?? {};
    this.nativeTooling = config.nativeTooling;
    this.createAgentsIfMissing = config.createAgentsIfMissing ?? true;
    this.requestTimeoutMs = config.requestTimeoutMs;
    this.onChildExit = config.onChildExit;
    this.cwd = config.cwd;
  }

  /** The live agent-mcp child's pid, or `undefined` when there is none (or the client cannot report it). */
  get childPid(): number | undefined {
    return this.client?.pid;
  }

  /**
   * Records how a client's child ended and forgets the client if it is the live one, so the NEXT
   * call spawns a fresh child through the same factory (same env, cwd and stores: the factory is
   * the single source of the spawn configuration).
   */
  private handleExit(client: IMcpToolClient, info: ChildExitInfo): void {
    this.exits.set(client, info);
    if (this.client === client) this.client = null;
    this.onChildExit?.(info);
  }

  /** Forgets `client` if it is the live one (a call just proved its transport closed). */
  private drop(client: IMcpToolClient): void {
    if (this.client === client) this.client = null;
  }

  /** The live client, or the shared in-flight connect that will produce one. */
  private getClient(): Promise<IMcpToolClient> {
    if (this.client) return Promise.resolve(this.client);
    if (!this.connecting) {
      const attempt = this.openClient();
      this.connecting = attempt;
      const settled = (): void => {
        if (this.connecting === attempt) this.connecting = null;
      };
      attempt.then(settled, settled);
    }
    return this.connecting;
  }

  private async openClient(): Promise<IMcpToolClient> {
    const client = this.makeClient();
    client.onExit?.((info) => this.handleExit(client, info));
    try {
      await client.connect();
    } catch (cause) {
      throw new ConnectFailure(client, cause);
    }
    this.client = client;
    this.everConnected = true;
    return client;
  }

  /**
   * A live client for `tool`. A spawn made because a previous client was lost counts against the
   * call's one reconnect (`budget`); a failed connect is a typed {@link AgentMcpUnavailableError}.
   */
  private async acquire(tool: string, budget: { reconnected: boolean }): Promise<IMcpToolClient> {
    if (!this.client && this.everConnected) budget.reconnected = true;
    try {
      return await this.getClient();
    } catch (err) {
      if (err instanceof ConnectFailure) {
        throw this.unavailable(
          tool,
          this.exits.get(err.client),
          err.cause,
          false,
          'could not connect to the agent-mcp child'
        );
      }
      throw err;
    }
  }

  private isTransportClosed(client: IMcpToolClient, err: unknown): boolean {
    if (this.exits.has(client)) return true;
    if (!(err instanceof Error)) return false;
    const code = (err as { code?: unknown }).code;
    if (code === ErrorCode.ConnectionClosed) return true;
    if (typeof code === 'string' && CLOSED_TRANSPORT_ERRNO.has(code)) return true;
    // The SDK client's own message once its transport has closed.
    return err.message === 'Not connected';
  }

  private unavailable(
    tool: string,
    info: ChildExitInfo | undefined,
    cause: unknown,
    callMayHaveExecuted: boolean,
    why: string
  ): AgentMcpUnavailableError {
    const exitCode = info?.exitCode ?? null;
    const signal = info?.signal ?? null;
    const stderrTail = info?.stderrTail ?? '';
    const ended = info
      ? `child exited (code ${exitCode ?? 'none'}${signal ? `, signal ${signal}` : ''})`
      : 'child exit not observed';
    const causeText = cause instanceof Error ? cause.message : String(cause);
    const tail = stderrTail ? `; stderr tail: ${stderrTail.slice(-500)}` : '';
    return new AgentMcpUnavailableError(
      `agent-mcp is unavailable for '${tool}': ${why}; ${ended}; ${causeText}${tail}`,
      tool,
      exitCode,
      signal,
      stderrTail,
      callMayHaveExecuted,
      cause
    );
  }

  /**
   * Sends one call, reconnecting at most ONCE (backlog 1938474d). A call made after the child died
   * runs on a fresh child. A call that dies mid-flight is re-sent only when `name` is a read-only
   * tool; anything else may already have executed (a `task` is a billed model call), so it is NOT
   * re-sent and surfaces as an {@link AgentMcpUnavailableError} with `callMayHaveExecuted`.
   */
  private async send(name: string, args: Record<string, unknown>): Promise<McpCallToolResult> {
    const options =
      this.requestTimeoutMs !== undefined ? { timeout: this.requestTimeoutMs } : undefined;
    const budget = { reconnected: false };
    let client = await this.acquire(name, budget);
    for (;;) {
      try {
        return await client.callTool({ name, arguments: args }, options);
      } catch (err) {
        if (!this.isTransportClosed(client, err)) throw err;
        this.drop(client);
        const info = this.exits.get(client);
        if (!READ_ONLY_TOOLS.has(name)) {
          throw this.unavailable(
            name,
            info,
            err,
            true,
            `the '${name}' call was in flight when the child ended and is not re-sent, because it may already have run`
          );
        }
        if (budget.reconnected) {
          throw this.unavailable(name, info, err, false, 'the child ended again after one reconnect');
        }
        client = await this.acquire(name, budget);
      }
    }
  }

  /**
   * Generic agent-mcp tool passthrough (parses the JSON text content, throws
   * `AgentMcpToolError` on `isError`). Public so non-dispatch callers — e.g.
   * dispatch-cli's `agents import` (backlog 09e84a88) — can drive
   * `agent_read`/`agent_create`/`agent_update` through the SAME real, wired
   * MCP client lifecycle this runner already manages for dispatch.
   *
   * If the agent-mcp child has died, the call reconnects once (see {@link send}); a second
   * consecutive failure throws {@link AgentMcpUnavailableError}.
   */
  async callTool<T>(
    name: string,
    args: Record<string, unknown>
  ): Promise<T> {
    const result = await this.send(name, args);
    const text = result.content?.[0]?.text ?? '';

    if (result.isError) {
      const match = ERROR_CODE_PATTERN.exec(text);
      throw new AgentMcpToolError(match?.[1] ?? 'UNKNOWN', match?.[2] ?? text);
    }

    try {
      return JSON.parse(text) as T;
    } catch {
      throw new AgentMcpToolError(
        'PARSE_ERROR',
        `Tool '${name}' returned non-JSON content: ${text}`
      );
    }
  }

  async ensureAgent(unit: DispatchUnit): Promise<void> {
    let exists = false;
    try {
      await this.callTool('agent_read', { name: unit.agent_name });
      exists = true;
    } catch (err) {
      if (!(err instanceof AgentMcpToolError) || err.code !== 'AGENT_NOT_FOUND') {
        throw err;
      }
    }

    if (exists) {
      // Reuse does NOTHING (ADR-0008 D4/D8): the stored definition is never
      // mutated by resolution. The dispatching cwd is threaded to the spawned
      // agent-mcp child (D9) instead, so the SAME stored definition — carrying
      // only declarative `nativeTooling`, no resolved root — is re-resolved
      // against THIS fire's cwd by the child at task time. Writing a resolved
      // `mcpServers` map here (the pre-fix behavior) would bake the first
      // dispatch's root into the definition and break portability, so it is
      // deliberately absent.
      return;
    }

    // No-auto-create mode (backlog f1dbd0f2): a DAG-named agent that is absent
    // must FAIL, never be silently (re)created with a default systemPrompt.
    // A persona imported then `agent_delete`d therefore fails the run
    // (AGENT_NOT_FOUND) instead of quietly becoming a different agent.
    if (!this.createAgentsIfMissing) {
      throw new AgentMcpToolError(
        'AGENT_NOT_FOUND',
        `Agent '${unit.agent_name}' does not exist and createAgentsIfMissing is false — ` +
          `a DAG/milestone may only name agents that already exist in the registry ` +
          `(backlog f1dbd0f2)`
      );
    }

    // `defaultMcpServers` is the runner's configured EXPLICIT set (backlog
    // daafe2d3): the host injects memory-server + backlog so a dispatch-created
    // agent can recall prior findings and read/write backlog items out of the
    // box. Omitted ⇒ `{}` — the pre-fix behavior, which also keeps the
    // `mcp_servers: null` catalog-lookup stub (PoC compiler.ts:1788) bypassed.
    // `nativeTooling` is stored DECLARATIVELY (ADR-0008 D4/D8): it carries no
    // resolved cwd/root, so the same definition is portable across dispatches;
    // the spawned agent-mcp child resolves it at task time against THIS fire's
    // cwd (D9). Only sent when configured, so a resolve-free caller's
    // `agent_create` payload stays byte-identical.
    await this.callTool('agent_create', {
      name: unit.agent_name,
      provider: bindingToAgentCreateProvider(unit.provider),
      systemPrompt: unit.systemPrompt ?? undefined,
      mcpServers: this.defaultMcpServers,
      ...(this.nativeTooling !== undefined
        ? { nativeTooling: this.nativeTooling }
        : {}),
    });
  }

  async fire(unit: DispatchUnit): Promise<{ taskId: string }> {
    if (unit.prompt == null) {
      throw new Error(
        `DispatchUnit '${unit.id}' has no compiled prompt (prompt is null) — cannot fire`
      );
    }
    // Thread the session when one is assigned (FEAT-DISPATCH-SESSION-001 /
    // fa9d3079). Omitted entirely otherwise so an un-sessioned unit sends
    // byte-for-byte the same `task` arguments as before this change.
    const args: Record<string, unknown> = {
      agent_name: unit.agent_name,
      prompt: unit.prompt,
    };
    if (unit.session_id) {
      args["session_id"] = unit.session_id;
      // Fire sessioned tasks in the BACKGROUND (03145a46). A sessioned task is
      // the only kind that can suspend for human input (HITL); agent-mcp
      // hard-blocks `request_human_input` for ephemeral tasks
      // (agent-engine-orchestrator/src/engine/orchestrator.ts). A synchronous
      // `task` call would block on the engine's `await userInputPromise` and
      // never return, so the MCP client aborts at its 60s request timeout
      // (`-32001`) — leaving the (real, persisted) suspension unobservable.
      // Background returns an immediate `{ task_id, status: 'pending' }`; the
      // existing `poll()` then observes `awaiting_input` (or `completed`) on the
      // same connection. Non-sessioned units stay synchronous: agent-mcp's
      // ephemeral branch is synchronous by design and ignores `background`.
      args["background"] = true;
    }

    const result = await this.callTool<{ task_id: string }>('task', args);
    return { taskId: result.task_id };
  }

  async poll(
    taskId: string
  ): Promise<{
    status: DispatchTaskStatus;
    usage: DispatchUsageReport | undefined;
    error?: string;
    resumeToken?: string;
  }> {
    const result = await this.callTool<{
      status: DispatchTaskStatus;
      usage?: DispatchUsageReport;
      error?: string;
      resumeToken?: string | null;
    }>('result', { task_id: taskId });
    return {
      status: result.status,
      usage: result.usage,
      ...(result.error !== undefined ? { error: result.error } : {}),
      // Only surface a real token; agent-mcp returns `resumeToken: null` for
      // every non-suspended task, and an absent key keeps `poll()` output
      // byte-identical to before for the common case.
      ...(result.resumeToken != null ? { resumeToken: result.resumeToken } : {}),
    };
  }

  async cancel(taskId: string): Promise<void> {
    await this.callTool('task_cancel', { task_id: taskId });
  }

  async queryTurns(taskId: string): Promise<RealUsageTurn[]> {
    const result = await this.callTool<{
      rows: Array<{
        call_index: number | null;
        input_tokens: number;
        output_tokens: number;
        created_at: string;
      }>;
    }>('usage_query', { task_id: taskId, grain: 'turn' });
    return result.rows
      .filter((r): r is typeof r & { call_index: number } => r.call_index != null)
      .map((r) => ({
        call_index: r.call_index,
        input_tokens: r.input_tokens,
        output_tokens: r.output_tokens,
        created_at: r.created_at,
      }));
  }

  /**
   * Closes the underlying MCP client (and, for the default client, its
   * spawned subprocess). Not part of `IDispatchAgentRunner` — callers and
   * tests own this lifecycle step and should invoke it during teardown.
   */
  async close(): Promise<void> {
    const client = this.client;
    this.client = null;
    this.connecting = null;
    if (client) await client.close();
  }
}
