/**
 * core.ts — the REAL, dependency-injected implementation behind every
 * `../api.ts` command. `api.ts` is apigen's extraction surface (plain,
 * schema-safe function signatures only — no interface-typed params, since
 * ts-json-schema-generator drives the generated CLI's flags from those
 * signatures). This module is where production wiring, injectable seams,
 * and anything worth unit-testing directly (without spawning the generated
 * CLI) actually lives — mirrors the split `@adhd/dispatch-orchestrator`
 * itself uses (a fully-DI'd core + thin default-wired callers).
 *
 * Every function here that touches a paid boundary (`runCycleCore`'s
 * non-dry-run path, `calibrateCore`) takes its runner as a REQUIRED
 * parameter with NO internal fallback — only `api.ts` supplies the real
 * `AgentMcpRunner` + production paths. Tests always inject `MockAgentRunner`
 * and a path under `tmp/dispatch-cli/`.
 */

import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

import {
  buildDispatchSelf,
  DISPATCH_SELF_ARGS_ENV,
  DISPATCH_SELF_ARGS_ENV_LEGACY,
  DISPATCH_SELF_COMMAND_ENV,
  DISPATCH_SELF_COMMAND_ENV_LEGACY,
} from '@adhd/agent-core-native-tooling';
import type { McpServerConfig, NativeToolingConfig } from '@adhd/agent-base-types';
import type {
  DagJson,
  DagSnapshot,
  DispatchUnit,
  IOptimizerDeps,
  MilestoneStatus,
  ModelTier,
  OperationAction,
  OperationDag,
  ValidationResult,
} from '@adhd/dispatch-base-spec';
import { describeNonDispatchDag, validateDagJson } from '@adhd/dispatch-base-spec';
import { createDagClient, type IDagClient } from '@adhd/dispatch-core-client';
import { createJsonFileSerializer } from '@adhd/dispatch-serializer-json';
import {
  optimize as computeOptimize,
  snapshot as computeSnapshot,
} from '@adhd/dispatch-core-optimizer';
import {
  AgentMcpRunner,
  DEFAULT_B_PER_TIER,
  DEFAULT_CONTEXT_WINDOW_PER_TIER,
  DEFAULT_POLL,
  FS_DESTRUCTIVE_ACTIONS,
  MockAgentRunner,
  acquireDispatchLock,
  orchestrateCycle,
  pollUntilTerminal,
  type AgentMcpRunnerConfig,
  type CycleResult,
  type IDispatchAgentRunner,
  type IMcpToolClient,
  type OrchestratorDeps,
  type PollConfig,
} from '@adhd/dispatch-orchestrator';
import type { ResolvedStores } from './stores.js';

// ---------------------------------------------------------------------------
// ── Shared helpers ───────────────────────────────────────────────────────────
// ---------------------------------------------------------------------------

/** Builds a real `IDagClient` reading/writing `dagPath` via the JSON-file serializer. */
export function buildClient(dagPath: string): IDagClient {
  return createDagClient(createJsonFileSerializer(dagPath));
}

/**
 * Throws if `dagPath` does not point to a readable dispatch DAG: a missing file
 * names the path; a file of the wrong shape (`{}`, a plan-state-machine plan)
 * throws the SAME message `validate` reports for it (5ee17367), so every command
 * says one thing about one file instead of crashing on `Object.values(undefined)`.
 */
async function guardDagExists(dagPath: string): Promise<void> {
  const serializer = createJsonFileSerializer(dagPath);
  const dag = await serializer.readDag();
  if (dag === null) {
    throw new Error(`dag file not found: ${dagPath}`);
  }
  const shapeProblem = describeNonDispatchDag(dag);
  if (shapeProblem !== null) throw new Error(shapeProblem);
}

/**
 * Cold-start `IOptimizerDeps` — sourced from `@adhd/dispatch-orchestrator`'s
 * own `DEFAULT_B_PER_TIER`/`DEFAULT_CONTEXT_WINDOW_PER_TIER` (imported, never
 * duplicated) so every command in this package agrees with the orchestrator
 * on what "uncalibrated" means.
 */
function buildOptimizerDeps(): IOptimizerDeps {
  return {
    bPerTier: DEFAULT_B_PER_TIER,
    contextWindowPerTier: DEFAULT_CONTEXT_WINDOW_PER_TIER,
  };
}

/** Every operation id owned by each milestone, keyed by milestone slug. */
function operationIdsByMilestone(dag: DagJson): Map<string, string[]> {
  const byMilestone = new Map<string, string[]>();
  // DagClient.load() always normalizes `operations` to array form before
  // returning — see DagClient's own internal methods (getOperation,
  // updateOperationStatus), which perform this exact cast without
  // re-normalizing. `dag` here always comes from `buildClient().load()`.
  for (const op of dag.operations as OperationDag[]) {
    const list = byMilestone.get(op.milestone) ?? [];
    list.push(op.id);
    byMilestone.set(op.milestone, list);
  }
  return byMilestone;
}

/** Every operation id that appears in at least one `dispatch_log` entry's `results[]`. */
function loggedOperationIds(dag: DagJson): Set<string> {
  const logged = new Set<string>();
  for (const entry of dag.dispatch_log) {
    for (const result of entry.results) logged.add(result.op_id);
  }
  return logged;
}

/**
 * The most recent HITL suspension recorded for `slug`, if any (03145a46).
 * Scans the dispatch_log for an entry that carries a `suspension` AND touches
 * one of the milestone's own operation ids; the LAST such entry wins (a
 * milestone suspended, resumed, and suspended again reports the live one).
 * Returns `null` when the milestone has never suspended.
 */
function latestSuspensionForMilestone(
  dag: DagJson,
  slug: string,
  ownOps: Map<string, string[]>
): { taskId: string; resumeToken: string } | null {
  const opIds = new Set(ownOps.get(slug) ?? []);
  if (opIds.size === 0) return null;
  let latest: { taskId: string; resumeToken: string } | null = null;
  for (const entry of dag.dispatch_log) {
    if (!entry.suspension) continue;
    if (entry.operations.some((opId) => opIds.has(opId))) {
      latest = entry.suspension;
    }
  }
  return latest;
}

/**
 * Production `AgentMcpRunner` wiring — matches agent-mcp's own documented
 * Quickstart invocation (packages/ai/agent-mcp/README.md): spawn the
 * published server via `npx -y @adhd/agent-mcp`.
 *
 * THIS IS A PAID BOUNDARY: every call made through the resulting runner
 * fires a real, billed model call. Used only by `api.ts`'s `run()` (when
 * `dryRun: false`) and `calibrate()` — never by this package's tests.
 */
/** How many directory levels to walk up from the entry script looking for the
 *  monorepo's `entrypoint/` directory. Generous enough to cover `src/lib`,
 *  `dist/`, and any build nesting, while bounded. */
const WORKSPACE_MARKER_SEARCH_DEPTH = 12;

/**
 * Base path used both to resolve the installed `@adhd/backlog` package and to
 * walk up to the monorepo root. Deliberately `process.argv[1]` (the entry
 * script) and NEVER `process.cwd()` — the original defect. `argv[1]` is a file
 * inside the running install (`…/entrypoint/dispatch-cli/dist/bin/cli.js` for
 * the published bin, `…/node_modules/vitest/…` under a test runner), so it
 * identifies the tree whose `node_modules` owns the dependencies, and it does
 * not change when a caller `cd`s elsewhere.
 */
function resolutionBase(): string {
  const entry = process.argv[1];
  if (!entry || entry.length === 0) return join(process.cwd(), 'index.js');
  // `process.argv[1]` keeps the path the CLI was launched BY. Launched through a symlink (a bin shim outside the
  // repo, or a macOS `/var` -> `/private/var` path), its parents are the link's directories, not the install's, so
  // neither `createRequire` nor the walk to `entrypoint/` would find the checkout (the c40c33e1 entry-guard class).
  try {
    return realpathSync(entry);
  } catch {
    return entry;
  }
}

/**
 * Resolve the `@adhd/backlog` MCP-server entry (`dist/index.js`) to an
 * ABSOLUTE path — never a `process.cwd()`-relative guess.
 *
 * The pre-fix default was
 * `join(process.cwd(), 'entrypoint', 'backlog', 'dist', 'index.js')`. That is
 * correct only when the caller happens to run from the monorepo root, and is
 * broken for every out-of-repo consumer (a published/installed
 * `@adhd/dispatch-cli`): their cwd has no `entrypoint/backlog/` at all, so the
 * spawned backlog server silently fails to start. Resolution order:
 *
 *   1. `ADHD_DISPATCH_BACKLOG_MCP_ENTRY` — an explicit override always wins
 *      (used verbatim, so a caller can point at any backlog build).
 *   2. `createRequire(import.meta.url).resolve('@adhd/backlog')` — the
 *      installed package's real entry. This is the correct resolution for a
 *      consumer that has `@adhd/backlog` installed.
 *   3. The monorepo checkout this CLI was launched from — the nearest ancestor
 *      directory containing `entrypoint/`, plus `entrypoint/backlog/dist/
 *      index.js`. Relative to the entry script (see {@link resolutionBase}), so
 *      it is INDEPENDENT of the caller's cwd.
 *
 * @throws when no candidate resolves (no override, `@adhd/backlog` not
 *   installed, and this CLI is not inside the monorepo) — fail loudly rather
 *   than hand the child a path that 404s at spawn time.
 */
export function resolveBacklogMcpEntry(
  env: NodeJS.ProcessEnv = process.env
): string {
  const override = env['ADHD_DISPATCH_BACKLOG_MCP_ENTRY'];
  if (override) return override;

  const base = resolutionBase();
  try {
    return createRequire(base).resolve('@adhd/backlog');
  } catch {
    // Not installed as a resolvable dependency — fall through to the
    // monorepo-relative path (the in-repo dev case).
  }

  let dir = dirname(base);
  for (let i = 0; i < WORKSPACE_MARKER_SEARCH_DEPTH; i++) {
    if (existsSync(join(dir, 'entrypoint'))) {
      return join(dir, 'entrypoint', 'backlog', 'dist', 'index.js');
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }

  throw new Error(
    'defaultDispatchMcpServers: cannot locate the @adhd/backlog MCP server entry. ' +
      'Install @adhd/backlog, or set ADHD_DISPATCH_BACKLOG_MCP_ENTRY to its ' +
      'dist/index.js absolute path.'
  );
}

/**
 * The default `mcpServers` every dispatch-created agent is born with (backlog
 * daafe2d3): the memory-server (so a dispatched agent can recall prior
 * findings) and the backlog MCP server (so it can read/write backlog items) —
 * neither was wired before, so an agent created for dispatch work had no
 * memory or backlog access at all.
 *
 * Wire-shaped (transport-discriminated) — exactly the JSON `agent_create`
 * accepts. Both entries are environment-overridable:
 *   - `ADHD_DISPATCH_MEMORY_MCP_URL`    (default `http://localhost:3099/sse`)
 *   - `ADHD_DISPATCH_BACKLOG_MCP_ENTRY` (override; else resolved by
 *     {@link resolveBacklogMcpEntry} — installed package, then monorepo)
 */
export function defaultDispatchMcpServers(
  env: NodeJS.ProcessEnv = process.env
): Record<string, Record<string, unknown>> {
  const memoryUrl =
    env['ADHD_DISPATCH_MEMORY_MCP_URL'] ?? 'http://localhost:3099/sse';
  const backlogEntry = resolveBacklogMcpEntry(env);

  return {
    'memory-server': { transport: 'sse', url: memoryUrl },
    backlog: {
      transport: 'stdio',
      command: 'node',
      args: [backlogEntry, 'serve', '--transport', 'mcp'],
    },
  };
}

/**
 * The REAL agent-mcp launch config for THIS host — the SINGLE source is
 * `buildDispatchSelf` in `@adhd/agent-core-native-tooling` (A2: agent-mcp and
 * dispatch-cli previously each authored their own launch config, with two
 * different default argvs and two different env-var pairs). Env-overridable so a
 * hermetic test or an out-of-repo caller can point at a local build:
 *   - `ADHD_AGENT_MCP_COMMAND` (default `npx`)
 *   - `ADHD_AGENT_MCP_ARGS`    (whitespace-separated; default `-y @adhd/agent-mcp@latest`)
 */
function resolveAgentMcpLaunch(env: NodeJS.ProcessEnv): {
  command: string;
  args: string[];
} {
  const cfg = buildDispatchSelf(env);
  if (cfg.transport !== 'stdio') {
    throw new Error('buildDispatchSelf must return a stdio agent-mcp config');
  }
  return { command: cfg.command, args: cfg.args ?? [] };
}

/**
 * The REAL agent-mcp MCP server launch config for THIS host, surfaced as the
 * `dispatch` member of the native toolset (ADR-0008 D1). It is the SAME
 * command/argv `buildProductionAgentMcpRunner` spawns, both derived from the ONE
 * shared producer (`buildDispatchSelf`, A2) — never an authored wrapper; the
 * dispatched agent's registry routes the `agent-mcp` name to agent-mcp's real,
 * in-process tool surface.
 */
export function buildDispatchSelfServer(
  env: NodeJS.ProcessEnv = process.env
): McpServerConfig {
  return buildDispatchSelf(env);
}

/** Options for {@link resolveDispatchMcpServers}. */
export interface ResolveDispatchMcpServersOptions {
  /** Env for the backlog/memory entries. */
  env?: NodeJS.ProcessEnv;
  /**
   * Caller-supplied explicit servers that are merged over the default
   * `memory-server`/`backlog` half (explicit wins per key). These are the ONLY
   * entries in a stored `mcpServers`; the native toolset lives on
   * `nativeTooling` (D1/D4).
   */
  explicit?: Record<string, McpServerConfig>;
}

/**
 * The DECLARATIVE native toolset a dispatch-created agent is born with
 * (ADR-0008 D1/D3): the standardized `{fs:true, shell:true, dispatch:true}`
 * defaults. `true` is the zero-override builtin alias (D3) — it is stored as-is
 * and resolved at TASK time, never expanded into a resolved server here.
 */
export const DEFAULT_DISPATCH_NATIVE_TOOLING: NativeToolingConfig = {
  fs: true,
  shell: true,
  dispatch: true,
};

/** Options for {@link resolveDispatchNativeTooling}. */
export interface ResolveDispatchNativeToolingOptions {
  /**
   * Declarative native-tooling config to STORE on the agent. Absent ⇒ the
   * standardized defaults (`{fs:true, shell:true, dispatch:true}`, D8); set a
   * member to `false` to omit it, or pass overrides (e.g. `{fs:{root:'/custom'}}`
   * or a custom `McpServerConfig`).
   */
  nativeTooling?: NativeToolingConfig;
}

/**
 * The declarative `nativeTooling` a dispatch-created agent is STORED with
 * (ADR-0008 D3/D4/D8). Returns the caller's declarative config when supplied,
 * else {@link DEFAULT_DISPATCH_NATIVE_TOOLING}.
 *
 * This function NEVER resolves fs/shell roots or cwd: resolution is TASK time,
 * in the spawned agent-mcp child, against the child's cwd (threaded by the host,
 * D9). Storing a resolved map here would be the exact definition-time-root bug
 * D4 exists to remove.
 */
export function resolveDispatchNativeTooling(
  opts: ResolveDispatchNativeToolingOptions = {}
): NativeToolingConfig {
  return opts.nativeTooling ?? DEFAULT_DISPATCH_NATIVE_TOOLING;
}

/**
 * The EXPLICIT `mcpServers` a dispatch-created agent is born with (backlog
 * daafe2d3): `memory-server` + `backlog` (from
 * {@link defaultDispatchMcpServers}), plus any caller-supplied `explicit`
 * servers (which win per key). This is the DECLARATIVE half only — no
 * fs/shell/dispatch server and no dispatching cwd/absolute root is present, so
 * the stored `mcpServers` is byte-identical regardless of where the dispatch is
 * fired from (ADR-0008 D4/D8).
 *
 * The native toolset (fs / shell / dispatch self) is NOT produced here: it goes
 * on the agent as {@link resolveDispatchNativeTooling}'s declarative
 * `nativeTooling` and is resolved by the spawned agent-mcp child at task time
 * (the ONE producer is `@adhd/agent-core-native-tooling`, in the child — this
 * host is never a second producer).
 */
export function resolveDispatchMcpServers(
  opts: ResolveDispatchMcpServersOptions = {}
): Record<string, McpServerConfig> {
  const env = opts.env ?? process.env;
  const explicitHalf = defaultDispatchMcpServers(env) as unknown as Record<
    string,
    McpServerConfig
  >;
  return { ...explicitHalf, ...(opts.explicit ?? {}) };
}

/**
 * The cwd a production dispatch roots at (ADR-0008 D4): the operator's
 * `--tools-root`, else the dispatching host's `process.cwd()`. Kept as a named
 * function so the runner cwd and `OrchestratorDeps.toolsRoot` are provably the
 * same value (`--tools-root` stays consistent with the resolved fs/shell roots).
 */
export function resolveProductionRunnerCwd(toolsRoot?: string): string {
  return toolsRoot ?? process.cwd();
}

/** Canonical request-timeout env name (ms) for the spawned agent-mcp runner. */
export const AGENT_MCP_REQUEST_TIMEOUT_ENV = 'ADHD_AGENT_MCP_REQUEST_TIMEOUT_MS';
/** LEGACY request-timeout env name — honoured as a FALLBACK (64e7ebe7). */
export const AGENT_MCP_REQUEST_TIMEOUT_ENV_LEGACY =
  'ADHD_DISPATCH_AGENT_MCP_REQUEST_TIMEOUT_MS';

/** Legacy `ADHD_DISPATCH_AGENT_MCP_*` names and the canonical name replacing each. */
const LEGACY_AGENT_MCP_ENV: ReadonlyArray<readonly [legacy: string, canonical: string]> = [
  [DISPATCH_SELF_COMMAND_ENV_LEGACY, DISPATCH_SELF_COMMAND_ENV],
  [DISPATCH_SELF_ARGS_ENV_LEGACY, DISPATCH_SELF_ARGS_ENV],
  [AGENT_MCP_REQUEST_TIMEOUT_ENV_LEGACY, AGENT_MCP_REQUEST_TIMEOUT_ENV],
];

/**
 * Emit exactly ONE deprecation warning on STDERR (never stdout — stdout carries
 * the CLI's JSON payload) when any legacy `ADHD_DISPATCH_AGENT_MCP_*` name is
 * set, naming the canonical replacement for each. Silent when only canonical
 * names are set.
 */
function warnLegacyAgentMcpEnv(env: NodeJS.ProcessEnv): void {
  const used = LEGACY_AGENT_MCP_ENV.filter(([legacy]) => env[legacy]);
  if (used.length === 0) return;
  const detail = used.map(([legacy, canonical]) => `${legacy} -> ${canonical}`).join(', ');
  process.stderr.write(
    `dispatch-cli: DEPRECATED env var(s) in use (${detail}); the legacy ADHD_DISPATCH_AGENT_MCP_* names are a one-release fallback — set the ADHD_AGENT_MCP_* name instead.\n`
  );
}

/**
 * Production `AgentMcpRunner` wiring — spawns agent-mcp via `npx -y
 * @adhd/agent-mcp` by default (matching agent-mcp's documented Quickstart).
 *
 * The launch is the ONE shared producer `buildDispatchSelf` (A2) — the SAME
 * command/argv/env-pair agent-mcp itself surfaces as the `dispatch` member:
 *   - `ADHD_AGENT_MCP_COMMAND` (default `npx`)
 *   - `ADHD_AGENT_MCP_ARGS`    (whitespace-separated; default
 *     `-y @adhd/agent-mcp@latest`)
 */
export interface ProductionRunnerOverrides {
  /** Test seam: inject the MCP client instead of spawning `command`/`args`. */
  clientFactory?: () => IMcpToolClient;
  /**
   * Extra env vars merged over the current process env for the SPAWNED
   * agent-mcp child. Used by hermetic e2e (isolated `HOME` + a temp
   * `ADHD_AGENT_DATABASE_PATH` so `loadEnvHierarchy`'s `<cwd>/.env` override can
   * never redirect the store — ADR-0008 D11).
   */
  env?: Record<string, string>;
  /**
   * No-auto-create override (backlog f1dbd0f2). Defaults to `false` for the
   * dispatch host: a DAG's `agent` field names an operator-owned agent, and a
   * missing one (e.g. a persona since `agent_delete`d) must FAIL the run rather
   * than be silently re-created with an empty/default systemPrompt. `calibrate`
   * opts back in with `true` — it mints a synthetic null-task agent that never
   * pre-exists.
   */
  createAgentsIfMissing?: boolean;
  /**
   * The DISPATCHING cwd (ADR-0008 D4/D9). Threaded to the spawned agent-mcp
   * child, so the child resolves the agent's declarative `nativeTooling` against
   * THIS directory at task time (its `process.cwd()`), and a nested fs/shell
   * server is rooted/cwd'd here. Never baked into the stored definition.
   * Default: `process.cwd()`.
   */
  cwd?: string;
  /**
   * Declarative native-tooling config STORED on every dispatch-created agent
   * (ADR-0008 D3). Default: {@link DEFAULT_DISPATCH_NATIVE_TOOLING}
   * (`{fs:true, shell:true, dispatch:true}`). Carries no resolved root.
   */
  nativeTooling?: NativeToolingConfig;
  /** Extra explicit `mcpServers` (WIN over the native toolset per key, D1). */
  mcpServers?: Record<string, McpServerConfig>;
  /**
   * The stores this runner launches against (3b715df2). Absent ⇒ production,
   * exactly as before sandboxes existed: process.env passes through to the
   * child and the stock `defaultDispatchMcpServers` are stored on agents. With
   * `resolveStores({ sandbox })` ⇒ the child gets the sandbox store paths as
   * explicit env, and agents are stored with the sandbox server list.
   */
  stores?: ResolvedStores;
}

export function buildProductionAgentMcpRunner(
  env: NodeJS.ProcessEnv = process.env,
  overrides: ProductionRunnerOverrides = {}
): AgentMcpRunner {
  return new AgentMcpRunner(resolveProductionRunnerConfig(env, overrides));
}

/**
 * The resolved launch config {@link buildProductionAgentMcpRunner} hands to
 * `AgentMcpRunner`: command/argv, cwd, the `mcpServers` stored on agents, the
 * child's explicit env, timeouts. Exposed so the production default (env
 * passthrough, stock servers) and the sandbox variant are asserted on the
 * config itself rather than inferred from a spawned child.
 */
export function resolveProductionRunnerConfig(
  env: NodeJS.ProcessEnv = process.env,
  overrides: ProductionRunnerOverrides = {}
): AgentMcpRunnerConfig {
  const { command, args } = resolveAgentMcpLaunch(env);
  warnLegacyAgentMcpEnv(env);
  // Canonical name first; the legacy name is a one-release FALLBACK (64e7ebe7).
  const rawTimeout =
    env[AGENT_MCP_REQUEST_TIMEOUT_ENV] ||
    env[AGENT_MCP_REQUEST_TIMEOUT_ENV_LEGACY];
  const requestTimeoutMs = rawTimeout ? Number(rawTimeout) : DEFAULT_POLL.timeoutMs;
  // The dispatching cwd: the spawned agent-mcp child's process.cwd(), against
  // which it resolves the agent's declarative nativeTooling at task time (D4/D9).
  // Read per call; NEVER resolved into a stored root.
  const cwd = overrides.cwd ?? process.cwd();
  // Explicit env for the child: empty in production (process.env passes through),
  // the sandbox store paths under `--sandbox`; a caller's `overrides.env` wins.
  const childEnv = { ...(overrides.stores?.childEnv ?? {}), ...(overrides.env ?? {}) };
  return {
    command,
    args,
    // Thread the dispatching cwd (D9): the spawned agent-mcp's process.cwd() is
    // the dispatch directory, so its task-time native resolution roots fs/shell
    // there — with no stored root.
    cwd,
    // The EXPLICIT half only: memory-server + backlog (+ caller explicit). No
    // fs/shell/dispatch server is baked here; the native toolset below is stored
    // declaratively and resolved by the child (ADR-0008 D4/D8).
    defaultMcpServers: (overrides.stores
      ? { ...overrides.stores.mcpServers, ...(overrides.mcpServers ?? {}) }
      : resolveDispatchMcpServers({
          env,
          ...(overrides.mcpServers !== undefined
            ? { explicit: overrides.mcpServers }
            : {}),
        })) as unknown as Record<string, Record<string, unknown>>,
    // The DECLARATIVE native toolset STORED on the agent (D3/D4/D8). Never a
    // resolved root — the child resolves it at task time against `cwd` above.
    nativeTooling: resolveDispatchNativeTooling({
      ...(overrides.nativeTooling !== undefined
        ? { nativeTooling: overrides.nativeTooling }
        : {}),
    }) as unknown as Record<string, unknown>,
    // DAG-named agents must already exist (f1dbd0f2): never silently
    // (re)create a missing/deleted persona. `calibrate` overrides this.
    createAgentsIfMissing: overrides.createAgentsIfMissing ?? false,
    // Align the MCP per-request timeout with the orchestrator poll budget
    // (DEFAULT_POLL) so a synchronous `task` call can never be aborted at the
    // SDK's 60s default before the poll deadline it is paired with — the
    // "60s MCP abort vs Ns poll" mismatch. Sessioned tasks already fire in the
    // background (03145a46); this covers the synchronous ephemeral path too.
    requestTimeoutMs,
    ...(Object.keys(childEnv).length > 0 ? { env: childEnv } : {}),
    ...(overrides.clientFactory ? { clientFactory: overrides.clientFactory } : {}),
  };
}

// ---------------------------------------------------------------------------
// ── validate ─────────────────────────────────────────────────────────────────
// ---------------------------------------------------------------------------

/** Reads `dagPath` via the JSON-file serializer and runs `validateDagJson` over it. */
export async function validateCore(dagPath: string): Promise<ValidationResult> {
  const serializer = createJsonFileSerializer(dagPath);
  const dag = await serializer.readDag();
  if (dag === null) {
    return {
      valid: false,
      errors: [{ path: '', message: `dag file not found: ${dagPath}` }],
    };
  }
  return validateDagJson(dag);
}

// ---------------------------------------------------------------------------
// ── snapshot / optimize / eligible ──────────────────────────────────────────
// ---------------------------------------------------------------------------

/** Real `DagClient` load + `@adhd/dispatch-core-optimizer`'s `snapshot()`. Read-only. */
export async function snapshotCore(dagPath: string): Promise<DagSnapshot> {
  await guardDagExists(dagPath);
  const dag = await buildClient(dagPath).load();
  return computeSnapshot(dag, buildOptimizerDeps());
}

/** `snapshotCore()` + the greedy `optimize()`. Read-only — dispatches nothing. */
export async function optimizeCore(dagPath: string): Promise<DispatchUnit[]> {
  await guardDagExists(dagPath);
  const dag = await buildClient(dagPath).load();
  const deps = buildOptimizerDeps();
  return computeOptimize(computeSnapshot(dag, deps), deps);
}

/** `DagClient.getEligibleMilestones()` — dispatch_log-derived completion. Read-only. */
export async function eligibleCore(dagPath: string): Promise<string[]> {
  await guardDagExists(dagPath);
  return buildClient(dagPath).getEligibleMilestones();
}

// ---------------------------------------------------------------------------
// ── status ───────────────────────────────────────────────────────────────────
// ---------------------------------------------------------------------------

export interface MilestoneStatusEntry {
  /** The snapshot-derived status — composition, not reimplementation (see snapshotCore). */
  status: MilestoneStatus;
  /** This milestone's own operation ids that have at least one recorded dispatch_log result. */
  loggedOperationIds: string[];
  tokensEstimated: number | null;
  tokensActual: number | null;
  /**
   * Present iff `status === 'awaiting_input'` (03145a46): the suspended
   * agent-mcp task and the opaque `resumeToken` to pass to agent-mcp's
   * `task_resume` to release it. Read from the milestone's most recent
   * dispatch_log entry carrying a `suspension` — so a fresh `dispatch-cli
   * status` process can surface a suspension fired by an earlier process.
   */
  awaitingInput?: { taskId: string; resumeToken: string };
}

/**
 * Per-milestone status report: `status`/`tokensEstimated`/`tokensActual` are
 * carried straight from the current `DagSnapshot` (never recomputed —
 * `@adhd/dispatch-core-optimizer`'s `snapshot()` is the single source of truth for
 * completion semantics); `loggedOperationIds` is derived locally from
 * `dag.operations` + `dag.dispatch_log`, the one piece `MilestoneSnapshot`
 * doesn't already carry. Read-only.
 */
export async function statusCore(
  dagPath: string
): Promise<Record<string, MilestoneStatusEntry>> {
  await guardDagExists(dagPath);
  const dag = await buildClient(dagPath).load();
  const snap = computeSnapshot(dag, buildOptimizerDeps());
  const ownOps = operationIdsByMilestone(dag);
  const logged = loggedOperationIds(dag);

  const report: Record<string, MilestoneStatusEntry> = {};
  for (const [slug, ms] of Object.entries(snap.milestones)) {
    const awaitingInput =
      ms.status === 'awaiting_input'
        ? latestSuspensionForMilestone(dag, slug, ownOps)
        : null;
    report[slug] = {
      status: ms.status,
      loggedOperationIds: (ownOps.get(slug) ?? []).filter((id) => logged.has(id)),
      tokensEstimated: ms.tokens_estimated,
      tokensActual: ms.tokens_actual,
      ...(awaitingInput ? { awaitingInput } : {}),
    };
  }
  return report;
}

// ---------------------------------------------------------------------------
// ── run (one orchestrator cycle) ─────────────────────────────────────────────
// ---------------------------------------------------------------------------

/**
 * dispatch-cli's own tmp namespace for `MockAgentRunner`'s debug output
 * (CLAUDE.md "Test/ephemeral artifacts" — one canonical `tmp/<package>/…`
 * root; the orchestrator package's own default,
 * `tmp/dispatch-orchestrator/mock-debug`, is a DIFFERENT package's
 * namespace and would scatter a dry-run's debug artifacts across packages).
 * Exported so tests can assert the default wiring ran, and clean up after it.
 */
export const DEFAULT_RUN_DEBUG_DIR = join(process.cwd(), 'tmp', 'dispatch-cli', 'run-debug');

/**
 * Runs exactly one `@adhd/dispatch-orchestrator` scheduling cycle against
 * `dagPath`.
 *
 * @param dryRun - `true` → a fresh `MockAgentRunner` (safe default; writes
 *   its inspectable debug artifacts under `DEFAULT_RUN_DEBUG_DIR`). `false`
 *   → `buildProductionAgentMcpRunner()` — THE PAID BOUNDARY.
 * @param runnerOverride - Test-only seam: when supplied, wins over `dryRun`
 *   entirely (lets a test inject its own `MockAgentRunner` instance — e.g.
 *   scoped to a test-local debug dir — and inspect `firedUnits`/
 *   `ensureAgentCalls` afterwards). Never supplied by `api.ts`. The caller owns
 *   its lifetime: `runCycleCore` never closes it. The production runner this
 *   function builds itself (`dryRun: false`, no override) is closed on return
 *   and on throw (432c9933).
 * @param allowedFsActions - FEAT-DISPATCH-GOVERNANCE-001: comma-parsed
 *   `OperationAction` names (from `--allow-fs`) permitted to actually
 *   execute their `fs.move`/`fs.delete`/`fs.scaffold`/`fs.edit` tool-call op
 *   this cycle. Default: `[]` — every destructive fs op is denied unless
 *   explicitly opted in. Rejects (throws, before ever touching a runner or
 *   the filesystem) any entry that is not one of
 *   `@adhd/dispatch-orchestrator`'s `FS_DESTRUCTIVE_ACTIONS`.
 * @param toolsRoot - BUG-DISPATCH-CLI-TOOLSROOT-001 (found during
 *   FEAT-DISPATCH-GOVERNANCE-001's code review): before this parameter
 *   existed, `runCycleCore` never set `OrchestratorDeps.toolsRoot` at all, so
 *   `@adhd/dispatch-orchestrator`'s `resolveToolPath` fell back to its own
 *   default of `process.cwd()` — wherever the CLI happened to be invoked
 *   from — rather than any path scoped to the plan being run. From
 *   `--tools-root` (`bin/cli.ts`) via `api.ts`'s `run`. Optional; defaults to
 *   `process.cwd()`, matching `@adhd/dispatch-orchestrator`'s own default so
 *   omitting the flag is a no-op change in behavior.
 * @param stores - 3b715df2: the stores the production runner launches against
 *   (`resolveStores`). Absent ⇒ production, unchanged. Ignored on a dry run or
 *   with a `runnerOverride`.
 */
export async function runCycleCore(
  dagPath: string,
  dryRun: boolean,
  runnerOverride?: IDispatchAgentRunner,
  allowedFsActions: string[] = [],
  toolsRoot?: string,
  stores?: ResolvedStores
): Promise<CycleResult> {
  await guardDagExists(dagPath);
  for (const action of allowedFsActions) {
    if (!FS_DESTRUCTIVE_ACTIONS.has(action as OperationAction)) {
      throw new Error(
        `runCycleCore: unknown --allow-fs action '${action}' — expected one of ` +
          `${[...FS_DESTRUCTIVE_ACTIONS].join(', ')}`
      );
    }
  }
  // The runner this call builds, and only that one, is closed on the way out
  // (432c9933): a given `runnerOverride` belongs to the caller, a dry run's
  // `MockAgentRunner` owns no process.
  let ownedRunner: AgentMcpRunner | null = null;
  const runner =
    runnerOverride ??
    (dryRun
      ? new MockAgentRunner({ debugDir: DEFAULT_RUN_DEBUG_DIR })
      : (ownedRunner = buildProductionAgentMcpRunner(process.env, {
          // Root the production runner at the SAME cwd the orchestrator scopes
          // its fs ops to (`--tools-root`, else process.cwd()), so the resolved
          // fs/shell roots and `OrchestratorDeps.toolsRoot` never diverge
          // (ADR-0008 D4 / NAT-TOOL-5 AC3).
          cwd: resolveProductionRunnerCwd(toolsRoot),
          ...(stores !== undefined ? { stores } : {}),
        })));

  try {
    const deps: OrchestratorDeps = {
      client: buildClient(dagPath),
      optimizer: { snapshot: computeSnapshot, optimize: computeOptimize },
      runner,
      bPerTier: DEFAULT_B_PER_TIER,
      contextWindowPerTier: DEFAULT_CONTEXT_WINDOW_PER_TIER,
      allowedFsActions: allowedFsActions as OperationAction[],
      ...(toolsRoot !== undefined ? { toolsRoot } : {}),
    };
    // Duplicate-dispatch guard (backlog d794287f D-AC3): a live run of this DAG
    // may exist at most once, across processes. Dry runs take the same lock:
    // `orchestrateCycle` saves the dag in both modes, so a dry run must not write
    // the file while a live run holds it. A second `run` (dry or wet) against the
    // same dag while the first is live is refused with `DuplicateDispatchError`.
    return await withDagLock(dagPath, () => orchestrateCycle(deps));
  } finally {
    if (ownedRunner) await closeOwnedRunner(ownedRunner, 'runCycleCore');
  }
}

/**
 * Closes a runner this module built, reaping its agent-mcp child. A close that
 * fails is logged to stderr (stdout carries the CLI's JSON payload) and never
 * thrown: the cycle's own result or error is the truth the caller needs.
 */
async function closeOwnedRunner(runner: { close(): Promise<void> }, owner: string): Promise<void> {
  try {
    await runner.close();
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    process.stderr.write(`dispatch-cli: ${owner}: closing the agent-mcp runner failed: ${reason}\n`);
  }
}

/**
 * Runs `fn` while holding the live-dispatch lock for `dagPath`, releasing it on
 * return or throw. The lock is per DAG file and fail-fast: a second holder in
 * another process is refused immediately with `DuplicateDispatchError`, never
 * queued. `runCycleCore` takes this lock for exactly ONE cycle and releases it on
 * return; nothing in dispatch-cli loops over cycles. A caller that runs several
 * cycles (for example one driving the `orchestrate` generator of
 * `@adhd/dispatch-orchestrator`) must wrap its whole loop here, and must not call
 * `runCycleCore` inside it (the lock is not reentrant), so the lock spans every
 * cycle.
 *
 * NOT reentrant: nesting `withDagLock` for the same DAG inside `fn` (or calling
 * it from code already running under the lock, such as `runCycleCore`, which
 * takes the lock itself) finds this process's own live pid in the lock and
 * is refused with a `DuplicateDispatchError` whose `heldBySelf` is true. Take
 * the lock once at the outermost entrypoint.
 * @throws {DuplicateDispatchError} when a live process already holds the lock.
 */
export async function withDagLock<T>(dagPath: string, fn: () => Promise<T>): Promise<T> {
  const lock = acquireDispatchLock(dispatchLockPath(dagPath), resolve(dagPath));
  try {
    return await fn();
  } finally {
    lock.release();
  }
}

/**
 * Where the live-dispatch lock for `dagPath` lives: a per-DAG file under the OS
 * temp dir (never inside the repo tree, so a run cannot dirty the working tree
 * and a crash leaves only a stale, pid-checked file).
 */
export function dispatchLockPath(dagPath: string): string {
  const id = createHash('sha256').update(resolve(dagPath)).digest('hex').slice(0, 16);
  return join(tmpdir(), 'adhd-dispatch-locks', `${id}.lock`);
}

// ---------------------------------------------------------------------------
// ── calibrate ────────────────────────────────────────────────────────────────
// ---------------------------------------------------------------------------

const VALID_MODEL_TIERS: readonly ModelTier[] = ['Haiku', 'Sonnet', 'Opus'];

/** Validates a plain string against `ModelTier`'s three allowed values, throwing a clear error otherwise. */
export function assertModelTier(modelTier: string): ModelTier {
  if ((VALID_MODEL_TIERS as readonly string[]).includes(modelTier)) {
    return modelTier as ModelTier;
  }
  throw new Error(
    `calibrate: unknown modelTier '${modelTier}' — expected one of ${VALID_MODEL_TIERS.join(', ')}`
  );
}

/**
 * Production calibration-store path (SCOPE.md §C4 / §Open Decisions #2, and
 * `@adhd/dispatch-orchestrator`'s `ICalibrationPlaceholder` doc comment,
 * which names this exact path as the future B-calibration store).
 */
export const DEFAULT_CALIBRATION_PATH = join(homedir(), '.adhd', 'dispatch-calibration.json');

export interface CalibrationResult {
  modelTier: ModelTier;
  /** input + output tokens of the null-task turn — the measured baseline "B" for this tier. */
  measuredB: number;
  inputTokens: number;
  outputTokens: number;
  writtenTo: string;
}

const NULL_TASK_PROMPT = 'Respond with only the word "ok". Take no other action.';

function buildNullTaskUnit(modelTier: ModelTier): DispatchUnit {
  const now = new Date().toISOString();
  return {
    id: `dispatch-cli-calibration-${modelTier.toLowerCase()}-${Date.now()}`,
    milestones: [],
    operations: [],
    model: modelTier,
    effort: 'low',
    two_stage: false,
    provider: null,
    agent_name: `dispatch-cli-calibration-${modelTier.toLowerCase()}`,
    execution_mode: 'model-dispatch',
    mcp_servers: {},
    resolved_max_tokens: null,
    background: true,
    systemPrompt: null,
    prompt: NULL_TASK_PROMPT,
    context_files: [],
    si_bytes: 0,
    tokens_estimated: null,
    fits_context_window: true,
    sentinel_role: null,
    dispatch_log_id: null,
    remote_task_id: null,
    result: null,
    status: 'pending',
    started_at: now,
    completed_at: null,
    tokens_actual: null,
  };
}

function readExistingCalibration(outputPath: string): Record<string, number> {
  try {
    const parsed = JSON.parse(readFileSync(outputPath, 'utf8')) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, number>;
    }
  } catch {
    // missing file, unreadable, or malformed JSON — start fresh.
  }
  return {};
}

/**
 * Fires a trivial "null task" (a minimal, side-effect-free prompt) against
 * `runner` to measure a baseline per-tier token cost ("B"), then merges the
 * result into the JSON calibration store at `outputPath` (keyed by model
 * tier, preserving any other tiers already recorded there) and returns the
 * measurement.
 *
 * `runner` and `outputPath` are REQUIRED parameters with NO internal
 * fallback — `calibrate()` (the apigen-extracted, CLI-facing wrapper in
 * `../api.ts`) is the only caller that supplies the real `AgentMcpRunner` +
 * `DEFAULT_CALIBRATION_PATH` (a real, billed model call + a write under the
 * user's home directory). Tests call this function directly with a
 * `MockAgentRunner` and a path under `tmp/dispatch-cli/` — never the
 * production defaults.
 */
export async function calibrateCore(
  modelTier: string,
  runner: IDispatchAgentRunner | (() => IDispatchAgentRunner),
  outputPath: string,
  pollOverrides?: { poll?: PollConfig; sleep?: (ms: number) => Promise<void> }
): Promise<CalibrationResult> {
  const tier = assertModelTier(modelTier);
  const resolvedRunner = typeof runner === 'function' ? runner() : runner;
  // A runner this call built from a factory is its to close (432c9933); a runner
  // instance the caller passed in stays the caller's.
  const owned = typeof runner === 'function' ? (resolvedRunner as Partial<{ close(): Promise<void> }>) : null;
  const poll = pollOverrides?.poll ?? DEFAULT_POLL;
  const sleep =
    pollOverrides?.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));

  const unit = buildNullTaskUnit(tier);
  let usage: Awaited<ReturnType<typeof pollUntilTerminal>>['usage'];
  try {
    await resolvedRunner.ensureAgent(unit);
    const fired = await resolvedRunner.fire(unit);
    ({ usage } = await pollUntilTerminal(resolvedRunner, fired.taskId, poll, sleep));
  } finally {
    if (owned?.close) await closeOwnedRunner(owned as { close(): Promise<void> }, 'calibrateCore');
  }

  const inputTokens = usage?.direct.inputTokens ?? 0;
  const outputTokens = usage?.direct.outputTokens ?? 0;
  const measuredB = inputTokens + outputTokens;

  const existing = readExistingCalibration(outputPath);
  existing[tier] = measuredB;
  mkdirSync(dirname(outputPath), { recursive: true });
  writeFileSync(outputPath, JSON.stringify(existing, null, 2) + '\n', 'utf8');

  return { modelTier: tier, measuredB, inputTokens, outputTokens, writtenTo: outputPath };
}
