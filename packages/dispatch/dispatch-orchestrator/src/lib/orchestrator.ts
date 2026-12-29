/**
 * orchestrator.ts — the MINIMAL dispatch loop for @adhd/dispatch-orchestrator.
 *
 * One scheduling cycle (`orchestrateCycle`): load dag.json -> RECONCILE any
 * HITL-suspended milestone whose task has since reached a terminal status
 * (03145a46 follow-up, 48b14ec1) -> optimizer.snapshot()
 * -> optimizer.optimize() -> for each DispatchUnit: resolve provider/max_tokens ->
 * runner.ensureAgent -> runner.fire -> poll until terminal (bounded deadline) ->
 * run every packed milestone's guard (shell exec) -> append ONE dispatch_log entry
 * (turns + op results + guard results) -> persist dag. `orchestrate()` repeats
 * `orchestrateCycle()` until a cycle reports `terminal: true`.
 *
 * See docs/plan/dispatch-completion/superseded/dispatch-production/dag.json milestones["orchestrator-core"],
 * docs/plan/dispatch-completion/superseded/dispatch-optimizer/{SCOPE.md,DECISIONS.md,WORKFLOW.md}, and
 * packages/ai/agent-mcp/README.md for the design this composes.
 *
 * COMPOSITION, NOT REIMPLEMENTATION — eligibility/completion semantics belong
 * entirely to @adhd/dispatch-core-optimizer's `snapshot()`/`optimize()` (D-07,
 * SCOPE.md §N1 step 4 `deriveMilestoneStatus`, §N2 step 1
 * `selectPackableMilestones`) and to @adhd/dispatch-core-client's `DagClient`. This
 * module's only job is to drive real dispatch (agent-mcp via
 * `IDispatchAgentRunner`) and real guard verification, then write results back
 * into the exact shape those two already understand: a milestone becomes
 * "complete" purely because this module appended a passing
 * `{ op_id: "<slug>.guard", guard_result: "pass" }` `DispatchResult` to
 * `dispatch_log` (see snapshot.ts `synthesizeGuardOp`/`deriveMilestoneStatus`).
 * That is also what makes RESUMPTION free: reload dag.json, re-snapshot, and
 * `optimize()`'s `status === 'pending'` filter (optimize.ts
 * `selectPackableMilestones`) naturally excludes anything already marked
 * complete/failed — no bespoke "already done" bookkeeping lives in this file.
 */

import { randomUUID } from 'node:crypto';
import { exec as execCallback } from 'node:child_process';
import * as fsp from 'node:fs/promises';
import * as nodePath from 'node:path';

import type {
  DagJson,
  DagSnapshot,
  DispatchLogEntry,
  DispatchNote,
  DispatchResult,
  DispatchUnit,
  GuardResult,
  ICalibrationStore,
  IOptimizerDeps,
  MilestoneDag,
  OperationAction,
  OperationDag,
  OperationStatus,
  Turn,
} from '@adhd/dispatch-base-spec';
import { mergeDagChanges, type IDagClient } from '@adhd/dispatch-core-client';

import type {
  DispatchTaskStatus,
  DispatchUsageReport,
  IDispatchAgentRunner,
  RealUsageTurn,
} from './agent-runner.js';
import { AgentMcpToolError } from './agent-runner.js';
import { LivenessMonitor, type LivenessConfig } from './liveness.js';

// ---------------------------------------------------------------------------
// ── DETERMINISM SEAMS ────────────────────────────────────────────────────────
// Every seam below is injectable with a production default, and every default
// is pure/deterministic-shaped so tests can swap in a fixed clock, a
// zero-delay sleep, and a scripted guardExec — no wall-clock waits or
// Date.now() assertions anywhere in this module's own logic.
// ---------------------------------------------------------------------------

/** Injectable ISO-8601 clock. Production default: `() => new Date().toISOString()`. */
export type ClockFn = () => string;

/** Injectable dispatch_log entry id factory. Production default: `crypto.randomUUID()`. */
export type IdFactoryFn = () => string;

/** Injectable delay used between polls. Production default: real `setTimeout`. */
export type SleepFn = (ms: number) => Promise<void>;

/** Bounded polling configuration for `runner.poll()`. */
export interface PollConfig {
  /** Delay between polls, in ms. */
  intervalMs: number;
  /** Total time budget across all polls before giving up, in ms. */
  timeoutMs: number;
}

/** Result of running a milestone's `guard` command. */
export interface GuardExecResult {
  /** Process exit code; `null` if the process was killed by a signal (e.g. on timeout). */
  exitCode: number | null;
  /** Combined stdout+stderr, already capped — see `GUARD_OUTPUT_CAP_BYTES`. */
  output: string;
}

/** Injectable guard-command executor. Production default: `node:child_process` `exec`. */
export type GuardExecFn = (
  command: string,
  timeoutMs: number
) => Promise<GuardExecResult>;

/**
 * Real outcome of executing a single `type: "tool-call"` operation (see
 * `ToolCallExecFn`). `result` is the handler's own return payload on success;
 * `error` is a human-readable message on failure. Never a bare boolean —
 * every outcome carries enough payload to become `DispatchResult.tool_result`
 * verbatim.
 */
export interface ToolCallResult {
  ok: boolean;
  result?: unknown;
  error?: string;
}

/**
 * Injectable tool-call executor — the seam BUG-DISPATCH-EXEC-001 fixes.
 * Production default: `defaultToolCallExec` (real in-process execution of the
 * D-13/D-18 dag-mutation + fs verbs). Tests can inject a scripted double for
 * deterministic failure-path coverage without touching the real filesystem.
 */
export type ToolCallExecFn = (
  op: OperationDag,
  dag: DagJson
) => Promise<ToolCallResult> | ToolCallResult;

// ---------------------------------------------------------------------------
// ── OPTIONAL / FUTURE-FACING SEAMS ───────────────────────────────────────────
// ---------------------------------------------------------------------------

/**
 * `plugins.io` — optional file-system enrichment forwarded into
 * `IOptimizerDeps.fileSizes`/`.readFiles`. Omitting it is the documented fast
 * path: `snapshot()` degrades gracefully (si_bytes stays 0; tokens_estimated
 * still computes from ki_estimate + b_eff alone).
 */
export interface IOrchestratorIoPlugin {
  fileSizes?(paths: string[]): Map<string, number>;
  readFiles?(paths: string[]): Map<string, string>;
}

/**
 * `plugins.gitnexus` — reserved for future wiring. As of this milestone,
 * @adhd/dispatch-core-optimizer's `snapshot()` has NO parameter that consumes a
 * gitnexus signal: `blast_radius`, `conflict`, and shape-op
 * `from`/`breaking`/`severity` are internal TODO stubs hardcoded inside
 * snapshot.ts (not threaded through `IOptimizerDeps`). This field exists only
 * so `OrchestratorDeps`'s shape doesn't need a breaking change once a real
 * seam is added — it is accepted here but never read. Flagged in the
 * orchestrator-core completion report.
 */
export type IOrchestratorGitnexusPlugin = Record<string, unknown>;

/**
 * @deprecated DEBT-DISPATCH-018: superseded by `@adhd/dispatch-base-spec`'s
 * `ICalibrationStore`, which this now aliases verbatim for source
 * compatibility with any existing `ICalibrationPlaceholder`-typed consumer.
 * Import `ICalibrationStore` from `@adhd/dispatch-base-spec` directly instead.
 */
export type ICalibrationPlaceholder = ICalibrationStore;

// ---------------------------------------------------------------------------
// ── OrchestratorDeps ─────────────────────────────────────────────────────────
// ---------------------------------------------------------------------------

/**
 * The subset of `@adhd/dispatch-core-optimizer`'s surface the orchestrator drives.
 * Injected (rather than imported directly) so this module never depends on
 * `@adhd/dispatch-core-optimizer` at the source level — the fixed pipeline
 * (snapshot -> enrich -> optimize -> dispatch -> poll -> record) stays fully
 * DI-composable, and a caller can inject a fake for pure unit tests of the
 * dispatch/guard/replan machinery without pulling in the real optimizer.
 */
export interface IOptimizerLike {
  snapshot(dag: DagJson, deps: IOptimizerDeps): DagSnapshot;
  optimize(snapshot: DagSnapshot, deps: IOptimizerDeps): DispatchUnit[];
}

export interface OrchestratorDeps {
  /** Loads/saves dag.json. Construct via `createDagClient(createJsonFileSerializer(path))`. */
  client: IDagClient;
  /** Real `{ snapshot, optimize }` from `@adhd/dispatch-core-optimizer`, or a test double. */
  optimizer: IOptimizerLike;
  /** Real `AgentMcpRunner` or `MockAgentRunner` (see `./agent-runner.js`). */
  runner: IDispatchAgentRunner;
  /** OPTIONAL. Both sub-fields optional; the fast path runs with neither. */
  plugins?: {
    io?: IOrchestratorIoPlugin;
    gitnexus?: IOrchestratorGitnexusPlugin;
  };
  /**
   * OPTIONAL (DEBT-DISPATCH-018). Read-only calibrated per-tier B values,
   * persisted by a calibration utility (SCOPE.md §C4 / §Open Decisions #2 —
   * `~/.adhd/dispatch-calibration.json`). When present, `resolveDeps()` reads
   * it once per cycle and merges its values over `bPerTier`/`DEFAULT_B_PER_TIER`
   * (calibrated values win per-tier; tiers absent from the store keep their
   * cold-start default) before feeding `IOptimizerDeps.bPerTier` — so
   * calibration data actually reaches the optimizer instead of sitting unread.
   */
  calibration?: ICalibrationStore;
  /** Cold-start B per tier, fed into `IOptimizerDeps.bPerTier`. Default: `DEFAULT_B_PER_TIER`. Overridden per-tier by `calibration.read()` when `calibration` is supplied. */
  bPerTier?: Record<string, number>;
  /** Cold-start context window per tier, fed into `IOptimizerDeps.contextWindowPerTier`. Default: `DEFAULT_CONTEXT_WINDOW_PER_TIER`. */
  contextWindowPerTier?: Record<string, number>;
  /** Default: `() => new Date().toISOString()`. */
  clock?: ClockFn;
  /** Default: `() => randomUUID()`. */
  idFactory?: IdFactoryFn;
  /** Default: real `setTimeout`-based delay. */
  sleep?: SleepFn;
  /** Default: `DEFAULT_POLL`. */
  poll?: Partial<PollConfig>;
  /** Default: spawns `sh -c <guard>` via `node:child_process`. */
  guardExec?: GuardExecFn;
  /** Per-guard timeout, ms. Default: `DEFAULT_GUARD_TIMEOUT_MS` (5 minutes — "generous"). */
  guardTimeoutMs?: number;
  /**
   * Executes `type: "tool-call"` operations for real (BUG-DISPATCH-EXEC-001).
   * Default: `defaultToolCallExec`, scoped to `toolsRoot`.
   */
  toolCallExec?: ToolCallExecFn;
  /**
   * Filesystem root `fs.move`/`fs.delete`/`fs.scaffold` tool-call ops are
   * confined to (paths escaping this root are rejected as a failed outcome,
   * never executed). Default: `process.cwd()`. Only consumed by the default
   * `toolCallExec` — ignored if `toolCallExec` is injected.
   */
  toolsRoot?: string;
  /**
   * FEAT-DISPATCH-GOVERNANCE-001 / FEAT-DISPATCH-CAPFLOOR-002 — explicit
   * allowlist of `OperationAction`s the default `fs.*` policy gate permits
   * to actually execute. Default: `[]` — a DELIBERATE fail-closed change
   * from the prior behavior (every `fs.move`/`fs.delete`/`fs.scaffold`/
   * `fs.edit` op executed unconditionally). An action not in this list is
   * denied with `{ ok: false, error: "... denied by policy ..." }` and the
   * filesystem is never touched. Only consumed by the default `fsOpPolicy`
   * (below) — ignored if `fsOpPolicy` is injected directly.
   */
  allowedFsActions?: OperationAction[];
  /**
   * FEAT-DISPATCH-GOVERNANCE-001 — the fail-closed permission gate itself.
   * Default: `defaultFsOpPolicy(allowedFsActions)`. **Complete mediation:**
   * this policy governs the default executor AND any consumer-injected
   * `toolCallExec`, because `resolveDeps` wraps whichever executor is wired in
   * `withFsOpPolicy(exec, fsOpPolicy)`. Unlike `toolsRoot` — which genuinely
   * only reaches the default executor — injecting `toolCallExec` does NOT
   * bypass this gate, and a `fs.move`/`fs.delete`/`fs.scaffold`/`fs.edit` op
   * is still mediated at the op-dispatch layer before the injected executor
   * sees it. Inject a policy directly for richer rules (e.g. per-path) without
   * reimplementing the rest of `defaultToolCallExec`.
   */
  fsOpPolicy?: FsOpPolicyFn;
  /**
   * Safety cap for `orchestrate()`'s multi-cycle loop only (NOT consumed by
   * `orchestrateCycle()`, which always runs exactly one cycle regardless).
   * Guards against a pathological plan where every injected correction
   * milestone also fails its own guard: `optimize()` always finds the
   * freshly-injected 'pending' milestone eligible next cycle, so `terminal`
   * would otherwise never naturally become true. Default: `DEFAULT_MAX_CYCLES`.
   */
  maxCycles?: number;
  /**
   * When `true` (default), a per-unit transport/disk failure records a
   * `'failed'` dispatch-log entry and continues to the next unit without
   * aborting the cycle. When `false`, the error propagates up immediately.
   */
  continueOnError?: boolean;
  /**
   * OPTIONAL liveness heartbeats (backlog 7ed25125 D-AC2). When set, every
   * dispatched task is registered with a `LivenessMonitor`; each answered poll is
   * a heartbeat, and a task whose heartbeat has not been seen within
   * `deadlineMs` (measured on `nowMs`, injectable) is marked dead and its unit
   * failed instead of polling until the full `poll.timeoutMs`. Omitted: unchanged.
   */
  liveness?: LivenessConfig;
}

interface ResolvedDeps {
  client: IDagClient;
  optimizer: IOptimizerLike;
  runner: IDispatchAgentRunner;
  plugins: { io?: IOrchestratorIoPlugin; gitnexus?: IOrchestratorGitnexusPlugin };
  bPerTier: Record<string, number>;
  contextWindowPerTier: Record<string, number>;
  clock: ClockFn;
  idFactory: IdFactoryFn;
  sleep: SleepFn;
  poll: PollConfig;
  guardExec: GuardExecFn;
  guardTimeoutMs: number;
  toolCallExec: ToolCallExecFn;
  continueOnError: boolean;
  liveness?: LivenessMonitor;
}

// ---------------------------------------------------------------------------
// ── Defaults ─────────────────────────────────────────────────────────────────
// ---------------------------------------------------------------------------

/**
 * SCOPE.md §Open Decisions #2 cold-start recommendation. Matches
 * @adhd/dispatch-core-optimizer's own shipped test default
 * (src/test/fixtures.ts `defaultDeps()`) so the two packages agree on what
 * "uncalibrated" means.
 */
export const DEFAULT_B_PER_TIER: Readonly<Record<string, number>> = Object.freeze({
  Haiku: 8000,
  Sonnet: 15000,
  Opus: 27000,
});

/**
 * Full raw per-tier context window. Deliberately more generous than
 * SCOPE.md Part E's 16k/64k "merged-prompt degradation cliff" figures — that
 * number is a quality heuristic, never wired into `optimize()`'s W
 * consumption (`resolveContextWindow` in dispatch-optimizer/src/lib/optimize.ts
 * reads `context_window_per_tier` directly as the hard feasibility ceiling).
 * Matches dispatch-optimizer's own shipped test default.
 */
export const DEFAULT_CONTEXT_WINDOW_PER_TIER: Readonly<Record<string, number>> =
  Object.freeze({
    Haiku: 200000,
    Sonnet: 200000,
    Opus: 200000,
  });

export const DEFAULT_POLL: Readonly<PollConfig> = Object.freeze({
  intervalMs: 2000,
  timeoutMs: 10 * 60 * 1000, // 10 minutes
});

/** "Generous" per the orchestrator-core brief. */
export const DEFAULT_GUARD_TIMEOUT_MS = 5 * 60 * 1000; // 5 minutes

export const DEFAULT_MAX_CYCLES = 500;

const GUARD_OUTPUT_CAP_BYTES = 8 * 1024;
const GUARD_EXEC_AGENT_LABEL = 'dispatch-orchestrator:guard-exec';

/**
 * The largest prefix length (<= `cap`) that ends on a whole UTF-8 character
 * boundary — never inside a multi-byte sequence (DEBT-DISPATCH-017). A bare
 * `buf.toString('utf8', 0, cap)` silently corrupts output when `cap` lands
 * mid-sequence: Node's UTF-8 decoder replaces the truncated trailing bytes
 * with U+FFFD ("�") rather than erroring, so the cap byte count alone
 * is not a safe slice point for anything but ASCII.
 *
 * Walks back from `cap` at most 3 bytes (the longest UTF-8 continuation run)
 * looking for a lead byte (top two bits not `10`). If that lead byte's
 * declared sequence length would extend past `cap`, the whole (incomplete)
 * character is excluded by truncating before it instead of after it.
 */
function utf8SafeTruncateLength(buf: Buffer, cap: number): number {
  if (cap >= buf.byteLength) return buf.byteLength;
  const end = cap;
  for (let back = 1; back <= 4 && end - back >= 0; back++) {
    const leadPos = end - back;
    const byte = buf[leadPos];
    if ((byte & 0xc0) !== 0x80) {
      // Found a lead byte (or ASCII byte). Determine its declared sequence
      // length and check whether it fits entirely within `cap`.
      let seqLen: number;
      if ((byte & 0x80) === 0x00) seqLen = 1; // ASCII
      else if ((byte & 0xe0) === 0xc0) seqLen = 2;
      else if ((byte & 0xf0) === 0xe0) seqLen = 3;
      else if ((byte & 0xf8) === 0xf0) seqLen = 4;
      else seqLen = 1; // invalid lead byte — treat as a single stray byte
      return leadPos + seqLen <= cap ? cap : leadPos;
    }
  }
  // More than 3 consecutive continuation bytes immediately before `cap`
  // without finding a lead byte means malformed input this deep back —
  // fall back to the original (unsafe but bounded) cap rather than looping
  // further; `toString` will still produce a bounded, if imperfect, result.
  return cap;
}

function capOutput(s: string): string {
  const buf = Buffer.from(s, 'utf8');
  if (buf.byteLength <= GUARD_OUTPUT_CAP_BYTES) return s;
  const safeEnd = utf8SafeTruncateLength(buf, GUARD_OUTPUT_CAP_BYTES);
  return `${buf.toString('utf8', 0, safeEnd)}\n...[truncated at ${GUARD_OUTPUT_CAP_BYTES} bytes]`;
}

function defaultClock(): string {
  return new Date().toISOString();
}

function defaultIdFactory(): string {
  return randomUUID();
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Production guard executor: `node:child_process.exec`, which already runs
 * `command` via `/bin/sh -c` on POSIX (this package is platform:node — no
 * portability concern). Captures combined stdout+stderr, caps at
 * `GUARD_OUTPUT_CAP_BYTES`, and never rejects — a spawn failure or timeout is
 * reported as a non-zero/`null` exit code with the error folded into
 * `output`, so callers never need a try/catch around this seam.
 */
function defaultGuardExec(
  command: string,
  timeoutMs: number
): Promise<GuardExecResult> {
  return new Promise((resolve) => {
    execCallback(
      command,
      { timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024 },
      (error, stdout, stderr) => {
        const combined = `${stdout}${stderr}`;
        if (!error) {
          resolve({ exitCode: 0, output: capOutput(combined) });
          return;
        }
        const execError = error as NodeJS.ErrnoException & {
          code?: number | string;
          signal?: string;
        };
        const exitCode = typeof execError.code === 'number' ? execError.code : null;
        const timeoutNote =
          execError.signal === 'SIGTERM' ? ', likely exceeded guard timeout' : '';
        const signalNote = execError.signal
          ? ` (killed by ${execError.signal}${timeoutNote})`
          : '';
        const sep = combined === '' || combined.endsWith('\n') ? '' : '\n';
        resolve({
          exitCode,
          output: capOutput(
            `${combined}${sep}[guard exec error${signalNote}: ${error.message}]`
          ),
        });
      }
    );
  });
}

// ---------------------------------------------------------------------------
// ── Tool-call execution (BUG-DISPATCH-EXEC-001) ─────────────────────────────
//
// `type: "tool-call"` ops (D-13/D-18) were, until this fix, never actually
// executed — the loop below existed only to mark them 'skipped' and warn
// that `@adhd/dispatch-tools` "is not wired in". That package does not exist.
// Rather than fake a fix (still marking 'skipped' but suppressing the
// warning) or boiling the ocean (standing up a whole new publishable MCP
// server package for four dag-mutation verbs the orchestrator already has
// full in-memory access to), this executes the D-13 dag-mutation verbs
// (`dag.set-field`, `dag.clear-pending`, `dag.add-milestone`,
// `dag.append-dispatch-log`) and the D-13 fs verbs (`fs.move`, `fs.delete`,
// `fs.scaffold`) for REAL, in-process — exactly where D-18's `automated`
// actions already run, and exactly what a same-process `@adhd/dispatch-tools`
// client would have had to do anyway (mutate the same `dag: DagJson` this
// module already owns for the whole cycle and persists via `deps.client`).
// Injectable via `ToolCallExecFn` for tests/future real-MCP-server swap-in;
// `defaultToolCallExec` is the production default.
// ---------------------------------------------------------------------------

function requireStringArg(args: Record<string, unknown>, key: string): string {
  const value = args[key];
  if (typeof value !== 'string' || value.length === 0) {
    throw new Error(`missing required string arg '${key}'`);
  }
  return value;
}

const UNSAFE_PATH_SEGMENTS = new Set(['__proto__', 'constructor', 'prototype']);

/**
 * Minimal dot-path setter scoped to `dag.json`'s own JSON shape (e.g.
 * `"milestones.a.pending"`, `"optimization.b_override"`). Rejects prototype-
 * polluting segments and paths whose parent doesn't already resolve to an
 * object — `dag.set-field` sets an existing field, it never silently
 * scaffolds new nested structure.
 */
function setDagField(dag: DagJson, fieldPath: string, value: unknown): void {
  const segments = fieldPath.split('.');
  if (segments.length === 0 || segments.some((s) => UNSAFE_PATH_SEGMENTS.has(s) || s === '')) {
    throw new Error(`unsafe or empty path '${fieldPath}'`);
  }
  const lastSeg = segments[segments.length - 1];
  const parentSegs = segments.slice(0, -1);
  if (lastSeg === undefined) {
    throw new Error(`unsafe or empty path '${fieldPath}'`);
  }
  let cursor: Record<string, unknown> = dag as unknown as Record<string, unknown>;
  for (const seg of parentSegs) {
    const next = cursor[seg];
    if (next === null || typeof next !== 'object') {
      throw new Error(`path '${fieldPath}' does not resolve (missing/non-object segment '${seg}')`);
    }
    cursor = next as Record<string, unknown>;
  }
  cursor[lastSeg] = value;
}

/**
 * FEAT-DISPATCH-GOVERNANCE-001 / FEAT-DISPATCH-CAPFLOOR-002 — the
 * fail-closed permission gate for destructive `fs.*` tool-call ops.
 *
 * `resolveToolPath` (below) is a path-containment check only — it stops a
 * dag.json from reaching outside `toolsRoot`, but says nothing about
 * WHETHER an `fs.move`/`fs.delete`/`fs.scaffold`/`fs.edit` op should run at
 * all. Prior to this fix there was no such decision: every destructive fs
 * verb executed unconditionally the moment `defaultToolCallExec` reached its
 * case, regardless of `--dry-run`. This is a deliberate behavior change: by
 * default NO fs action is allowed (`allowedFsActions` defaults to `[]`), so
 * every destructive fs op fails closed unless explicitly allowlisted.
 */
export type FsOpDecision = 'allow' | 'deny';

/** Decides whether a single (already-resolved) `OperationDag` may execute its `fs.*` action. */
export type FsOpPolicyFn = (op: OperationDag) => FsOpDecision;

/**
 * Every `OperationAction` this gate governs. Exported so a caller building
 * its own `allowedFsActions` list (e.g. `dispatch-cli`'s `--allow-fs`
 * option, validating user-supplied action names) can check membership
 * without duplicating this list.
 */
export const FS_DESTRUCTIVE_ACTIONS: ReadonlySet<OperationAction> = new Set([
  'fs.move',
  'fs.delete',
  'fs.scaffold',
  'fs.edit',
]);

/**
 * Production default policy: allow only actions explicitly present in
 * `allowedFsActions`. An action outside `FS_DESTRUCTIVE_ACTIONS` (i.e. not
 * one of the four fs verbs this gate governs) is never consulted here —
 * this function is only ever called from the fs.* cases below.
 */
function defaultFsOpPolicy(allowedFsActions: ReadonlySet<OperationAction>): FsOpPolicyFn {
  return (op) => (allowedFsActions.has(op.action) ? 'allow' : 'deny');
}

/** The single, shared denial payload a policy-gated `fs.*` op returns. */
function fsOpDeniedResult(op: OperationDag): ToolCallResult {
  return {
    ok: false,
    error: `fs op '${op.action}' denied by policy — not in allowedFsActions`,
  };
}

/**
 * FEAT-DISPATCH-GOVERNANCE-001 — complete mediation. Wraps ANY `ToolCallExecFn`
 * — the default executor OR a consumer-injected one — so the fail-closed fs.*
 * policy is consulted at the op-dispatch layer, *before* the executor is
 * reached. Previously the gate lived only inside `defaultToolCallExec`, so a
 * consumer that injected its own `toolCallExec` bypassed it entirely. Applied
 * once in `resolveDeps`, so every tool-call op flowing through
 * `orchestrateCycle` is mediated regardless of which executor is wired.
 *
 * Only `FS_DESTRUCTIVE_ACTIONS` are consulted; every other action passes
 * through untouched.
 */
function withFsOpPolicy(exec: ToolCallExecFn, policy: FsOpPolicyFn): ToolCallExecFn {
  return (op, dag) =>
    FS_DESTRUCTIVE_ACTIONS.has(op.action) && policy(op) !== 'allow'
      ? Promise.resolve(fsOpDeniedResult(op))
      : exec(op, dag);
}

/**
 * Resolves an `fs.*` tool-call path relative to `root`, rejecting a path that
 * escapes it — by `..` traversal, by an absolute path outside root, OR by an
 * *existing* symlink anywhere along the path (or in `root` itself) whose real
 * target lands outside root. This is what stops a maliciously- or
 * buggily-authored dag.json from moving/deleting/scaffolding/editing files
 * outside the configured tools root through the ordinary symlink bypass.
 *
 * Containment is asserted twice:
 *
 *  1. **Lexically**, against `path.resolve(root)` — cheap, and it rejects a
 *     pure `..`/absolute escape even when the target does not exist yet.
 *  2. **Against the real path** (`fs.realpath`) of the nearest existing
 *     ancestor of both `root` and the target — this closes the symlink bypass
 *     where e.g. `root/link -> /etc` passes a lexical `startsWith(root)` test
 *     but the filesystem op follows the link outside root. The *nearest
 *     existing ancestor* is used because `fs.scaffold`/`fs.move` legitimately
 *     create paths that do not exist yet: we resolve the deepest part that
 *     does exist and reject if that resolved ancestor is outside root.
 *
 * `resolveToolPath` also REFUSES the tools root itself (a `rel` that resolves
 * to `.`/``). Before this, `fs.delete { path: '.', recursive: true }` passed
 * containment — `resolved === rootResolved` was explicitly permitted — and
 * wiped the entire tools root.
 *
 * KNOWN RESIDUAL (tracked: `64aa2b9b`): when the final path component is a
 * *dangling* symlink whose target does not exist, `fs.realpath` throws ENOENT,
 * step 2 walks up to the (in-root) nearest existing ancestor, and the check
 * therefore reports "inside root" — `fs.scaffold`'s `writeFile` would then
 * follow the dangling link and create the file at its outside target. The
 * guard above covers the `existing-target` case only; this dangling-symlink
 * case is deliberately NOT covered here.
 * Exploitation needs a pre-existing/checked-out dangling symlink under
 * `toolsRoot` (dag.json has no `fs.symlink` action) and only `fs.scaffold`
 * follows the link (`fs.move`/`fs.delete` act on the link itself). A
 * same-locus TOCTOU window (the op is performed on the lexical path after the
 * realpath check) remains open in the same tracked item.
 *
 * The path returned is the *lexical* resolution, not the realpath, so callers
 * and persisted results keep stable, human-readable paths; the realpath is used
 * only as the containment proof.
 */
async function resolveToolPath(root: string, rel: string): Promise<string> {
  const rootResolved = nodePath.resolve(root);
  const resolved = nodePath.resolve(rootResolved, rel);
  if (resolved === rootResolved) {
    throw new Error(
      `path '${rel}' resolves to the tools root itself — refusing to operate on the root`
    );
  }
  if (!resolved.startsWith(rootResolved + nodePath.sep)) {
    throw new Error(`path '${rel}' escapes tools root '${root}'`);
  }
  // Symlink-safe second line of defense: realpath the nearest existing ancestor
  // of both the root and the target, then re-assert containment on real paths.
  const rootReal = await realpathNearestExisting(rootResolved);
  const targetReal = await realpathNearestExisting(resolved);
  if (!isWithin(rootReal, targetReal)) {
    throw new Error(
      `path '${rel}' escapes tools root '${root}' (resolves outside it via a symlink)`
    );
  }
  return resolved;
}

/**
 * `fs.realpath` of `target` if it exists, otherwise of its nearest existing
 * ancestor (walking up until something resolves, terminating at the filesystem
 * root). Every symlink in the portion that exists is fully resolved; a
 * not-yet-created tail is not invented.
 */
async function realpathNearestExisting(target: string): Promise<string> {
  let current = target;
  for (;;) {
    try {
      return await fsp.realpath(current);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      const parent = nodePath.dirname(current);
      if (parent === current) return current; // reached the filesystem root
      current = parent;
    }
  }
}

/** True when `candidate` is `root` or lives underneath it (both already realpath'd). */
function isWithin(root: string, candidate: string): boolean {
  return candidate === root || candidate.startsWith(root + nodePath.sep);
}

/**
 * Real, in-process execution for `type: "tool-call"` operations. See the
 * module-level comment above for why this lives here rather than in a new
 * `@adhd/dispatch-tools` package. Never throws — every failure mode (bad
 * args, unknown action, fs error) resolves to `{ ok: false, error }`.
 */
async function defaultToolCallExec(
  op: OperationDag,
  dag: DagJson,
  toolsRoot: string,
  fsOpPolicy: FsOpPolicyFn
): Promise<ToolCallResult> {
  const args = (op.args ?? {}) as Record<string, unknown>;
  try {
    switch (op.action) {
      case 'dag.set-field': {
        const fieldPath = requireStringArg(args, 'path');
        const value = args['value'];
        setDagField(dag, fieldPath, value);
        return { ok: true, result: { path: fieldPath, value } };
      }
      case 'dag.clear-pending': {
        const slug = requireStringArg(args, 'milestone');
        const milestone = dag.milestones[slug];
        if (!milestone) {
          return { ok: false, error: `unknown milestone '${slug}'` };
        }
        milestone.pending = null;
        return { ok: true, result: { milestone: slug, pending: null } };
      }
      case 'dag.add-milestone': {
        const slug = requireStringArg(args, 'slug');
        if (dag.milestones[slug]) {
          return { ok: false, error: `milestone '${slug}' already exists` };
        }
        const input = (args['milestone'] ?? {}) as Partial<MilestoneDag>;
        const created: MilestoneDag = {
          description: input.description ?? '',
          authored_by: input.authored_by ?? op.authored_by,
          pending: input.pending ?? null,
          triggered_by: input.triggered_by ?? null,
          phase: input.phase ?? '',
          depends_on: input.depends_on ?? [],
          agent: input.agent ?? null,
          model: input.model ?? null,
          effort: input.effort ?? null,
          two_stage: input.two_stage ?? false,
          read_only: input.read_only ?? [],
          guard: input.guard ?? null,
        };
        if (input.rationale !== undefined) created.rationale = input.rationale;
        dag.milestones[slug] = created;
        return { ok: true, result: { slug } };
      }
      case 'dag.append-dispatch-log': {
        const input = (args['entry'] ?? {}) as Partial<DispatchLogEntry>;
        const nowIso = new Date().toISOString();
        const entry: DispatchLogEntry = {
          id: input.id ?? randomUUID(),
          kind: input.kind ?? 'execution',
          provider: input.provider ?? 'local',
          model: input.model ?? null,
          agent: input.agent ?? GUARD_EXEC_AGENT_LABEL,
          effort: input.effort ?? null,
          started_at: input.started_at ?? nowIso,
          completed_at: input.completed_at ?? nowIso,
          operations: input.operations ?? [],
          turns: input.turns ?? [],
          results: input.results ?? [],
          notes: input.notes ?? [],
        };
        dag.dispatch_log.push(entry);
        return { ok: true, result: { id: entry.id } };
      }
      case 'fs.move': {
        if (fsOpPolicy(op) !== 'allow') return fsOpDeniedResult(op);
        const from = await resolveToolPath(toolsRoot, requireStringArg(args, 'from'));
        const to = await resolveToolPath(toolsRoot, requireStringArg(args, 'to'));
        await fsp.mkdir(nodePath.dirname(to), { recursive: true });
        await fsp.rename(from, to);
        return { ok: true, result: { from, to } };
      }
      case 'fs.delete': {
        if (fsOpPolicy(op) !== 'allow') return fsOpDeniedResult(op);
        const target = await resolveToolPath(toolsRoot, requireStringArg(args, 'path'));
        const recursive = args['recursive'] === true;
        await fsp.rm(target, { recursive, force: false });
        return { ok: true, result: { path: target } };
      }
      case 'fs.scaffold': {
        if (fsOpPolicy(op) !== 'allow') return fsOpDeniedResult(op);
        const target = await resolveToolPath(toolsRoot, requireStringArg(args, 'path'));
        const content = typeof args['content'] === 'string' ? (args['content'] as string) : '';
        await fsp.mkdir(nodePath.dirname(target), { recursive: true });
        await fsp.writeFile(target, content, 'utf8');
        return {
          ok: true,
          result: { path: target, bytes: Buffer.byteLength(content, 'utf8') },
        };
      }
      case 'fs.edit': {
        if (fsOpPolicy(op) !== 'allow') return fsOpDeniedResult(op);
        const target = await resolveToolPath(toolsRoot, requireStringArg(args, 'path'));
        const find = requireStringArg(args, 'find');
        const replace = requireStringArg(args, 'replace');
        const content = await fsp.readFile(target, 'utf8');
        if (!content.includes(find)) {
          return { ok: false, error: `fs.edit: '${find}' not found in ${target}` };
        }
        // Callback form (never the raw string) so `$&`/`$1`/`$$` inside
        // `replace` are written LITERALLY instead of being expanded as JS
        // replacement patterns — the documented "replace this text with that
        // text" contract, not regex substitution.
        await fsp.writeFile(target, content.replace(find, () => replace), 'utf8');
        return { ok: true, result: { path: target } };
      }
      default:
        return {
          ok: false,
          error: `tool-call action '${op.action}' has no registered executor`,
        };
    }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

async function resolveDeps(deps: OrchestratorDeps): Promise<ResolvedDeps> {
  const toolsRoot = deps.toolsRoot ?? process.cwd();
  // FEAT-DISPATCH-GOVERNANCE-001: fail-closed by default — an empty allowlist
  // denies every fs.* action unless the caller explicitly opts in.
  const allowedFsActions = new Set<OperationAction>(deps.allowedFsActions ?? []);
  const fsOpPolicy = deps.fsOpPolicy ?? defaultFsOpPolicy(allowedFsActions);
  const coldStartBPerTier = deps.bPerTier ?? DEFAULT_B_PER_TIER;
  // DEBT-DISPATCH-018: when a calibration store is supplied, its persisted
  // per-tier B values win over the cold-start defaults (merged, not
  // replaced — a tier absent from the calibration data keeps its cold-start
  // value rather than disappearing). This is what actually wires
  // `ICalibrationStore` into the fast path; previously `calibration` was
  // accepted but never read.
  const calibrated = deps.calibration ? await deps.calibration.read() : null;
  const bPerTier = calibrated
    ? { ...coldStartBPerTier, ...calibrated }
    : coldStartBPerTier;
  return {
    client: deps.client,
    optimizer: deps.optimizer,
    runner: deps.runner,
    plugins: deps.plugins ?? {},
    bPerTier,
    contextWindowPerTier: deps.contextWindowPerTier ?? DEFAULT_CONTEXT_WINDOW_PER_TIER,
    clock: deps.clock ?? defaultClock,
    idFactory: deps.idFactory ?? defaultIdFactory,
    sleep: deps.sleep ?? defaultSleep,
    poll: { ...DEFAULT_POLL, ...deps.poll },
    guardExec: deps.guardExec ?? defaultGuardExec,
    guardTimeoutMs: deps.guardTimeoutMs ?? DEFAULT_GUARD_TIMEOUT_MS,
    // FEAT-DISPATCH-GOVERNANCE-001: mediate BOTH the default executor and any
    // consumer-injected `toolCallExec` at the op-dispatch layer — the wrapper is
    // the authoritative gate; `defaultToolCallExec`'s own inline checks remain
    // as defense-in-depth for a hypothetical direct caller.
    toolCallExec: withFsOpPolicy(
      deps.toolCallExec ??
        ((op, dagArg) => defaultToolCallExec(op, dagArg, toolsRoot, fsOpPolicy)),
      fsOpPolicy
    ),
    continueOnError: deps.continueOnError ?? true,
    ...(deps.liveness ? { liveness: new LivenessMonitor(deps.liveness) } : {}),
  };
}

// ---------------------------------------------------------------------------
// ── Result types ─────────────────────────────────────────────────────────────
// ---------------------------------------------------------------------------

/** Per-milestone guard outcome recorded while handling one dispatch unit. */
export interface MilestoneGuardOutcome {
  milestone: string;
  /** `null` when the underlying dispatch never completed, so the guard was never run. */
  guardResult: GuardResult | null;
  guardOutput: string;
  /** Slug of the correction milestone injected because this guard failed, or `null`. */
  injectedCorrection: string | null;
}

/** Summary of how one `DispatchUnit` was handled within a cycle. */
export interface DispatchedUnitSummary {
  unitId: string;
  milestones: string[];
  agentName: string;
  /** `null` when no agent dispatch occurred (guard-only / tool-call-only unit). */
  taskId: string | null;
  taskStatus: DispatchTaskStatus | null;
  /**
   * Present iff `taskStatus === 'awaiting_input'`: the suspended agent-mcp task
   * + its HITL `resumeToken` (also persisted on the dispatch_log entry's
   * `suspension` so a fresh `dispatch-cli status` process can read it).
   */
  suspension: { taskId: string; resumeToken: string } | null;
  dispatchLogEntryId: string;
  guardOutcomes: MilestoneGuardOutcome[];
}

/** Result of one scheduling cycle (`orchestrateCycle`). */
export interface CycleResult {
  /**
   * Every `DispatchUnit` handled this cycle, in dispatch order. Reconciled
   * HITL milestones (48b14ec1) appear first: a resumed task's completion is
   * reconciled into the DAG before dispatch selection, and its summary is
   * reported here (with `taskStatus` the resumed task's terminal status and
   * `suspension: null`).
   */
  dispatched: DispatchedUnitSummary[];
  /** Slugs of correction milestones injected this cycle (guard failures). */
  injectedMilestones: string[];
  /** Whether the run's changes were persisted to dag.json at least once this cycle. */
  persisted: boolean;
  /** True when there is no more work `orchestrate()` can do without external input. */
  terminal: boolean;
  /** Non-exhaustive: `'max-cycles-reached'` is synthesized only by `orchestrate()`, never `orchestrateCycle()`. */
  terminalReason: 'all-complete' | 'no-eligible-work' | 'max-cycles-reached' | null;
}

// ---------------------------------------------------------------------------
// ── Turn reconciliation (DEBT-DISPATCH-008) ─────────────────────────────────
// ---------------------------------------------------------------------------

/**
 * Reconciles real per-turn usage rows into `Turn[]` for
 * `DispatchLogEntry.turns`.
 *
 * ORIGINAL (DEBT-DISPATCH-008): this function mapped the runner's
 * `SynthesizedTurn[]` (agent-mcp's aggregate-only usage shape — no `turn`
 * index or timestamp) into `Turn[]`, assigning a 1-based `turn` index and
 * stamping `t` from an injected clock. Because `usageToTurns()` always
 * collapsed a task's real per-model-call history into exactly ONE
 * synthesized entry, a task that made N real model calls still produced
 * exactly one `Turn` here, never N.
 *
 * DEBT-DISPATCH-026: agent-mcp's MCP surface exposes the real per-call
 * breakdown via `usage_query` with `grain: 'turn'` (backed by
 * `usageQueryByGrain`/`turnGrainRows` against real `task_events` rows,
 * `packages/agent/agent-engine-orchestrator/src/tools/usage.ts`) — this
 * function now consumes that real per-turn data directly via
 * `IDispatchAgentRunner.queryTurns()`. `turn` is the row's own `call_index`
 * (already 1-based, in call order) and `t` is the row's own `created_at` —
 * both real, not synthesized — so `model_calls` is always exactly 1 per row
 * (one `Turn` IS one real model call now).
 */
export function reconcileTurns(rows: RealUsageTurn[]): Turn[] {
  return rows.map((r) => ({
    turn: r.call_index,
    input_tokens: r.input_tokens,
    output_tokens: r.output_tokens,
    t: r.created_at,
    model_calls: 1,
  }));
}

// ---------------------------------------------------------------------------
// ── Provider / max-tokens resolution ─────────────────────────────────────────
// ---------------------------------------------------------------------------

/**
 * Fills `DispatchUnit.provider`/`.resolved_max_tokens` from
 * `dag.providers`/`dag.effort_max_tokens`. `optimize()` always leaves these
 * `null` by design — see the `assembleUnit` docstring in
 * dispatch-optimizer/src/lib/optimize.ts: both fields require the full
 * `DagJson` (providers/effort_max_tokens live there, not on `DagSnapshot` or
 * `IOptimizerDeps`), and "orchestrator-core ... is the first component
 * downstream that holds the full DagJson and can fill them in." Mutates
 * `unit` in place — safe, because `optimize()`'s "does not mutate its input"
 * contract is about the *snapshot* it reads, not the fresh `DispatchUnit[]`
 * it returns as output.
 */
function resolveUnitProviderAndTokens(unit: DispatchUnit, dag: DagJson): void {
  if (unit.model != null) {
    unit.provider = dag.providers[unit.model] ?? null;
  }
  if (unit.effort != null) {
    unit.resolved_max_tokens = dag.effort_max_tokens[unit.effort] ?? null;
  }
}

// ---------------------------------------------------------------------------
// ── Polling ──────────────────────────────────────────────────────────────────
// ---------------------------------------------------------------------------

/**
 * Statuses that stop polling. `awaiting_input` (agent-mcp's human-in-the-loop
 * state) is terminal-until-resumed: `dispatchUnit` does NOT treat it as a
 * failure — it parks the unit and records the suspension (task id +
 * resumeToken) on the dispatch_log entry so `dispatch-cli status` can surface
 * it and an operator can `task_resume` it (03145a46). Polling forever would
 * hang the cycle; treating it as failed would inject a spurious correction.
 */
export const POLL_TERMINAL_STATUSES: ReadonlySet<DispatchTaskStatus> = new Set([
  'completed',
  'failed',
  'cancelled',
  'awaiting_input',
]);

export interface PollOutcome {
  status: DispatchTaskStatus;
  usage: DispatchUsageReport | undefined;
  timedOut: boolean;
  /** Task's recorded failure reason, when present (e.g. a policy violation). */
  error?: string;
  /** HITL resume token, present only when `status === 'awaiting_input'`. */
  resumeToken?: string;
  /** True when the liveness monitor marked the task dead (heartbeat stopped past its deadline). */
  dead?: boolean;
}

/**
 * Polls `runner.poll(taskId)` until a terminal status or the bounded deadline
 * (`poll.timeoutMs`, counted in `poll.intervalMs` increments via the injected
 * `sleep` — never a wall-clock read) is reached.
 */
export async function pollUntilTerminal(
  runner: IDispatchAgentRunner,
  taskId: string,
  poll: PollConfig,
  sleep: SleepFn,
  liveness?: LivenessMonitor
): Promise<PollOutcome> {
  let elapsedMs = 0;
  liveness?.register(taskId);
  for (;;) {
    let polled: Awaited<ReturnType<IDispatchAgentRunner['poll']>>;
    try {
      polled = await runner.poll(taskId);
      liveness?.heartbeat(taskId);
    } catch (err) {
      // Without a monitor a failing poll propagates exactly as before. With one,
      // a poll that cannot reach the task is a MISSED heartbeat: keep waiting
      // until the liveness deadline marks the task dead (or the poll budget ends).
      if (!liveness) throw err;
      const message = err instanceof Error ? err.message : String(err);
      if (liveness.sweep().includes(taskId)) {
        return { status: 'failed', usage: undefined, timedOut: false, dead: true, error: `liveness deadline (${liveness.deadlineMs}ms) exceeded — last poll error: ${message}` };
      }
      if (elapsedMs >= poll.timeoutMs) {
        return { status: 'failed', usage: undefined, timedOut: true, error: message };
      }
      await sleep(poll.intervalMs);
      elapsedMs += poll.intervalMs;
      continue;
    }
    const { status, usage, error, resumeToken } = polled;
    const token = resumeToken !== undefined ? { resumeToken } : {};
    if (POLL_TERMINAL_STATUSES.has(status)) {
      liveness?.finish(taskId);
      return { status, usage, timedOut: false, ...(error !== undefined ? { error } : {}), ...token };
    }
    if (elapsedMs >= poll.timeoutMs) {
      return { status, usage, timedOut: true, ...(error !== undefined ? { error } : {}), ...token };
    }
    await sleep(poll.intervalMs);
    elapsedMs += poll.intervalMs;
  }
}

// ---------------------------------------------------------------------------
// ── Replan injection (D-18 dag.inject) ──────────────────────────────────────
// ---------------------------------------------------------------------------

function nextCorrectionSlug(dag: DagJson, failedSlug: string): string {
  let n = 1;
  let candidate = `${failedSlug}-correction-${n}`;
  while (dag.milestones[candidate] !== undefined) {
    n += 1;
    candidate = `${failedSlug}-correction-${n}`;
  }
  return candidate;
}

/**
 * Replan injection (D-18 `dag.inject`; WORKFLOW.md "guard failure -> review +
 * correction milestones"): on guard failure for `failedSlug`, synthesize a
 * new milestone plus one generative `doc`-shaped operation and wire
 * `triggered_by` to the failing dispatch's id.
 *
 * SCOPE, DISCLOSED: this is a GENERIC, best-effort correction. It re-fires
 * the SAME agent/model/effort/guard as the failed milestone with a natural-
 * language "fix this" instruction (guard output inlined) — NOT a causally-
 * aware replan. WORKFLOW.md's richer example can target a *different*, truly
 * at-fault upstream milestone (e.g. an interface gap one layer up); that
 * requires plan-authoring judgment a generic loop does not have. This
 * function also does not rewire any OTHER milestone's `depends_on` onto the
 * correction, so a downstream milestone that depended on `failedSlug` will
 * not automatically pick up the fix — flagged in the completion report as a
 * BACKLOG-worthy follow-up (full replan choreography belongs to
 * workflow:plan-builder, not this minimal loop).
 *
 * Returns `null` (injects nothing) when `failedSlug`'s milestone has
 * `agent: null` — a true guard-only milestone (D-12) has no executor to hand
 * a correction to. Auto-injecting an LLM agent for what the schema defines as
 * a human-authored precondition (D-12: "pre-condition checks... human-
 * authored artifacts") would silently misrepresent the failure; the caller
 * records a note instead.
 */
function injectCorrectionMilestone(
  dag: DagJson,
  failedSlug: string,
  dispatchEntryId: string,
  guardOutput: string,
  extraReadOnly: string[]
): { slug: string; milestone: MilestoneDag; operation: OperationDag } | null {
  const original = dag.milestones[failedSlug];
  if (original?.agent == null) return null;

  const slug = nextCorrectionSlug(dag, failedSlug);
  const truncatedOutput =
    guardOutput.length > 1500 ? `${guardOutput.slice(0, 1500)}...[truncated]` : guardOutput;

  const milestone: MilestoneDag = {
    description: `Correction for milestone "${failedSlug}": its guard failed. Guard command: ${original.guard ?? '(none)'}\n\nGuard output:\n${truncatedOutput}\n\nDiagnose the cause and make the changes needed so the guard passes.`,
    rationale: `Auto-injected by dispatch-orchestrator (orchestrateCycle) after a guard failure on dispatch ${dispatchEntryId}.`,
    authored_by: 'dispatch-orchestrator',
    pending: null,
    triggered_by: dispatchEntryId,
    phase: original.phase,
    depends_on: [...original.depends_on],
    agent: original.agent,
    model: original.model,
    effort: original.effort,
    two_stage: false,
    read_only: Array.from(new Set([...original.read_only, ...extraReadOnly])),
    guard: original.guard,
  };

  const operation: OperationDag = {
    id: `${slug}.1`,
    milestone: slug,
    depends_on: [],
    type: 'generative',
    action: 'modify-body',
    file: null,
    symbol: null,
    provenance: 'assumed',
    confidence: 'assumed',
    audit_check: null,
    criteria: [],
    tool: null,
    args: null,
    guard: null,
    to_file: null,
    to_symbol: null,
    ki_estimate: null,
    ki_source: null,
    authored_by: 'dispatch-orchestrator',
    status: 'pending',
    shape: {
      kind: 'doc',
      description: `Fix milestone "${failedSlug}" so its guard passes.`,
      objective: `Guard command exits 0: ${original.guard ?? '(no guard configured)'}`,
      required_sections: [],
    },
  };

  return { slug, milestone, operation };
}

/**
 * Attempts to inject a correction for `slug`'s guard failure; on success,
 * writes the new milestone + operation into `dag`, records the slug in
 * `injectedSlugs`, and returns it. On failure (no agent to dispatch to),
 * pushes an explanatory note and returns `null`. Shared by both guard-exec
 * branches in `dispatchUnit` (dispatch-never-completed vs. guard-actually-ran).
 */
function injectFailureCorrection(
  dag: DagJson,
  slug: string,
  dispatchId: string,
  guardOutput: string,
  snap: DagSnapshot,
  injectedSlugs: string[],
  notes: DispatchNote[]
): string | null {
  const artifacts = snap.milestones[slug]?.artifacts ?? [];
  const injected = injectCorrectionMilestone(dag, slug, dispatchId, guardOutput, artifacts);
  if (!injected) {
    notes.push({
      level: 'error',
      text: `milestone '${slug}' guard failed and has no agent — cannot auto-inject a correction (guard-only milestones need manual intervention)`,
    });
    return null;
  }
  dag.milestones[injected.slug] = injected.milestone;
  (dag.operations as OperationDag[]).push(injected.operation);
  injectedSlugs.push(injected.slug);
  return injected.slug;
}

// ---------------------------------------------------------------------------
// ── Per-unit dispatch ────────────────────────────────────────────────────────
// ---------------------------------------------------------------------------

interface UnitGuardRunParams {
  deps: ResolvedDeps;
  dag: DagJson;
  snap: DagSnapshot;
  /** Owning unit id, for diagnostic notes only. */
  unitId: string;
  /** Milestones whose guards this run should evaluate. */
  milestoneSlugs: string[];
  /** The unit's own (non-guard) operation ids, in order. */
  operationIds: string[];
  dispatchId: string;
  /** Mutable op results (one per `operationIds`); guard entries are appended. */
  results: DispatchResult[];
  notes: DispatchNote[];
  /**
   * `true` when the underlying dispatch completed (or is a tool-call/guard-only
   * unit) so guards should actually execute; `false` when the dispatch never
   * completed (`opResultStatus === 'failed'`) or a HITL suspension is parked.
   */
  runGuards: boolean;
  /** Non-null only for a parked HITL suspension. */
  suspension: { taskId: string; resumeToken: string } | null;
  /** Task status/error for the "guard not run" diagnostic message. */
  taskStatus: DispatchTaskStatus | null;
  taskError: string | undefined;
}

/**
 * Executes every guard this unit is responsible for — the per-operation
 * automated guards (`type:'automated'`/`action:'guard'`) AND each milestone's
 * synthesized `<slug>.guard` — and (on failure) injects correction milestones.
 *
 * Extracted from `dispatchUnit` so the HITL reconciliation path
 * (`reconcileSuspendedUnits`, 48b14ec1) runs the SAME guard/correction logic on
 * a resumed unit it never fired itself, rather than reimplementing it.
 */
async function runUnitGuards(params: UnitGuardRunParams): Promise<{
  guardOpIds: string[];
  guardOutcomes: MilestoneGuardOutcome[];
  injectedSlugs: string[];
}> {
  const {
    deps,
    dag,
    snap,
    unitId,
    milestoneSlugs,
    operationIds,
    dispatchId,
    results,
    notes,
    runGuards,
    suspension,
    taskStatus,
    taskError,
  } = params;

  // Build operation lookup — needed for per-operation automated-guard routing.
  const opLookup = new Map<string, OperationDag>();
  for (const op of dag.operations as OperationDag[]) {
    opLookup.set(op.id, op);
  }

  // Execute per-operation automated guards (type:'automated'/action:'guard').
  // These are routed through the same GuardExecFn seam as milestone-level
  // guards, but operate at the operation level.
  for (const opId of operationIds) {
    const opDag = opLookup.get(opId);
    if (
      opDag?.type !== 'automated' ||
      opDag.action !== 'guard' ||
      opDag.guard == null
    ) {
      continue;
    }

    const resultEntry = results.find((r) => r.op_id === opId);
    if (!resultEntry) continue;

    if (!runGuards) {
      const guardRanAt = deps.clock();
      if (suspension) {
        // Suspended (HITL): not a failure — leave the guard unrun ('skipped',
        // null result) rather than a misleading 'fail'.
        resultEntry.status = 'skipped';
        resultEntry.guard_result = null;
        resultEntry.guard_output = `guard not run: task '${suspension.taskId}' suspended awaiting human input (awaiting_input) — resume with task_resume, then re-run the cycle`;
      } else {
        resultEntry.status = 'failed';
        resultEntry.guard_result = 'fail';
        resultEntry.guard_output = `guard not run: dispatch ${dispatchId} did not complete (task status: ${taskStatus ?? 'n/a'})${taskError ? `; task error: ${taskError}` : ''}`;
      }
      resultEntry.guard_ran_at = guardRanAt;
      continue;
    }

    const execResult = await deps.guardExec(opDag.guard, deps.guardTimeoutMs);
    const guardRanAt = deps.clock();
    const passed = execResult.exitCode === 0;
    resultEntry.status = passed ? 'complete' : 'failed';
    resultEntry.guard_result = passed ? 'pass' : 'fail';
    resultEntry.guard_output = execResult.output;
    resultEntry.guard_ran_at = guardRanAt;
  }

  const guardOpIds: string[] = [];
  const guardOutcomes: MilestoneGuardOutcome[] = [];
  const injectedSlugs: string[] = [];

  for (const slug of milestoneSlugs) {
    const milestone = dag.milestones[slug];
    if (!milestone) {
      notes.push({
        level: 'error',
        text: `unit '${unitId}' references unknown milestone '${slug}' — skipping its guard`,
      });
      continue;
    }
    const guardOpId = `${slug}.guard`;
    guardOpIds.push(guardOpId);

    if (!runGuards) {
      const guardRanAt = deps.clock();
      if (suspension) {
        // Suspended (HITL): park the milestone guard as unrun and inject NO
        // correction — the task is paused, not failed. The milestone's derived
        // status becomes 'awaiting_input' (deriveMilestoneStatus), which
        // `dispatch-cli status` surfaces.
        const suspendOutput = `guard not run: task '${suspension.taskId}' suspended awaiting human input (awaiting_input) — resume with task_resume, then re-run the cycle`;
        results.push({
          op_id: guardOpId,
          status: 'skipped',
          guard_result: null,
          guard_output: suspendOutput,
          guard_ran_at: guardRanAt,
        });
        guardOutcomes.push({
          milestone: slug,
          guardResult: null,
          guardOutput: suspendOutput,
          injectedCorrection: null,
        });
        continue;
      }
      const failOutput = `guard not run: dispatch ${dispatchId} did not complete (task status: ${taskStatus ?? 'n/a'})${taskError ? `; task error: ${taskError}` : ''}`;
      results.push({
        op_id: guardOpId,
        status: 'failed',
        guard_result: 'fail',
        guard_output: failOutput,
        guard_ran_at: guardRanAt,
      });
      const injectedSlug = injectFailureCorrection(
        dag,
        slug,
        dispatchId,
        failOutput,
        snap,
        injectedSlugs,
        notes
      );
      guardOutcomes.push({
        milestone: slug,
        guardResult: 'fail',
        guardOutput: failOutput,
        injectedCorrection: injectedSlug,
      });
      continue;
    }

    if (!milestone.guard) {
      // No guard configured — nothing to verify; treat as an automatic pass.
      const guardRanAt = deps.clock();
      results.push({
        op_id: guardOpId,
        status: 'complete',
        guard_result: 'pass',
        guard_output: null,
        guard_ran_at: guardRanAt,
      });
      guardOutcomes.push({
        milestone: slug,
        guardResult: 'pass',
        guardOutput: '',
        injectedCorrection: null,
      });
      continue;
    }

    const execResult = await deps.guardExec(milestone.guard, deps.guardTimeoutMs);
    const guardRanAt = deps.clock();
    const passed = execResult.exitCode === 0;
    results.push({
      op_id: guardOpId,
      status: passed ? 'complete' : 'failed',
      guard_result: passed ? 'pass' : 'fail',
      guard_output: execResult.output,
      guard_ran_at: guardRanAt,
    });

    const injectedSlug = passed
      ? null
      : injectFailureCorrection(
          dag,
          slug,
          dispatchId,
          execResult.output,
          snap,
          injectedSlugs,
          notes
        );
    guardOutcomes.push({
      milestone: slug,
      guardResult: passed ? 'pass' : 'fail',
      guardOutput: execResult.output,
      injectedCorrection: injectedSlug,
    });
  }

  return { guardOpIds, guardOutcomes, injectedSlugs };
}

/**
 * Handles one `DispatchUnit`: optionally fires+polls a real agent dispatch,
 * then runs every packed milestone's guard, injects corrections for failures,
 * and appends exactly ONE `DispatchLogEntry` to `dag.dispatch_log` covering
 * both the agent-dispatch outcome and every milestone's guard result.
 */
async function dispatchUnit(
  unit: DispatchUnit,
  dag: DagJson,
  snap: DagSnapshot,
  deps: ResolvedDeps
): Promise<{ summary: DispatchedUnitSummary; injectedSlugs: string[] }> {
  const dispatchId = deps.idFactory();
  const startedAt = deps.clock();
  const notes: DispatchNote[] = [];

  let turns: Turn[] = [];
  let taskId: string | null = null;
  let taskStatus: DispatchTaskStatus | null = null;
  // Task's recorded failure reason (e.g. an agent-mcp policy violation:
  // `[DELEGATION_NOT_ALLOWED] ...`). Surfaced into `dispatch_log` notes and
  // guard outputs so a depth/allowlist stop is visible (backlog 4e829a08).
  let taskError: string | undefined;
  // HITL suspension (03145a46): set when the agent-mcp task parked at
  // `awaiting_input` instead of completing. The unit is PAUSED, not failed —
  // persisted on the dispatch_log entry and surfaced by `dispatch-cli status`.
  let suspension: { taskId: string; resumeToken: string } | null = null;
  let opResultStatus: OperationStatus;
  // Previously: `unit.prompt != null` — behaviorally identical, since
  // assembleUnit() derives execution_mode from that SAME `prompt !== null`
  // condition (never from `model === null` alone: an all-tool-call batch
  // can carry a non-null model/agent yet compile to a null prompt). This is
  // now an explicit signal rather than an inference from compilePrompt's
  // return-value side effect (DEBT-DISPATCH-005 / BL-102).
  const hasRealDispatch = unit.execution_mode === 'model-dispatch';

  // Build operation lookup up front — needed both for real tool-call
  // execution (BUG-DISPATCH-EXEC-001) and for per-operation automated-guard
  // routing further below, regardless of which dispatch path this unit takes.
  const opLookup = new Map<string, OperationDag>();
  for (const op of dag.operations as OperationDag[]) {
    opLookup.set(op.id, op);
  }

  // Real per-op tool-call outcomes, keyed by op id. Populated below when this
  // unit has no generative content; consulted while building `results[]` so
  // each tool-call op's true outcome (never a blanket status) reaches the
  // dispatch_log — this is the fix for BUG-DISPATCH-EXEC-001.
  const toolCallOutcomes = new Map<string, ToolCallResult>();

  if (hasRealDispatch) {
    await deps.runner.ensureAgent(unit);
    const fired = await deps.runner.fire(unit);
    taskId = fired.taskId;

    const polled = await pollUntilTerminal(deps.runner, taskId, deps.poll, deps.sleep, deps.liveness);
    taskStatus = polled.status;
    taskError = polled.error;
    turns = reconcileTurns(await deps.runner.queryTurns(taskId));

    const errorSuffix = taskError ? `: ${taskError}` : '';

    if (polled.dead) {
      opResultStatus = 'failed';
      notes.push({
        level: 'error',
        text: `dispatch ${dispatchId}: task '${taskId}' marked DEAD — no heartbeat within the liveness deadline${errorSuffix} — marking operations failed, skipping milestone guard(s)`,
      });
    } else if (polled.timedOut) {
      opResultStatus = 'failed';
      notes.push({
        level: 'error',
        text: `dispatch ${dispatchId}: poll deadline (${deps.poll.timeoutMs}ms) exceeded for task '${taskId}' (last status: '${taskStatus}')${errorSuffix} — marking operations failed, skipping milestone guard(s)`,
      });
    } else if (taskStatus === 'completed') {
      opResultStatus = 'complete';
    } else if (taskStatus === 'awaiting_input') {
      // HITL: the task is SUSPENDED awaiting an operator decision, not failed.
      // Park the unit: record the suspension (task id + resumeToken) on the
      // dispatch_log entry so `dispatch-cli status` can surface it and an
      // operator can `task_resume` it. The unit's ops are 'skipped' (never
      // completed), and guards are deliberately NOT run and NO correction is
      // injected — verification is meaningless until the task actually
      // finishes after a resume.
      suspension = { taskId, resumeToken: polled.resumeToken ?? '' };
      opResultStatus = 'skipped';
      notes.push({
        level: 'info',
        text:
          `dispatch ${dispatchId}: task '${taskId}' is awaiting human input (HITL)` +
          `${polled.resumeToken ? ' — resumeToken recorded' : ' — no resumeToken returned'}` +
          ' — unit parked (operations skipped, guards not run); resume with `task_resume` then re-run the cycle',
      });
    } else {
      opResultStatus = 'failed';
      notes.push({
        level: 'warn',
        text: `dispatch ${dispatchId}: task '${taskId}' ended with status '${taskStatus}' (not 'completed')${errorSuffix} — marking operations failed, skipping milestone guard(s)`,
      });
    }
  } else if (unit.operations.length > 0) {
    // Non-empty operations with no prompt — tool-call ops (D-13 dag-mutation
    // + fs verbs) are executed for REAL below via `deps.toolCallExec`
    // (BUG-DISPATCH-EXEC-001 fix). Automated guard ops are executed inline
    // further down via op-level guard routing. Any OTHER automated action
    // (dag.inject/dag.wait/non-guard exec) has no registered executor yet
    // and is honestly marked 'skipped' — never silently claimed complete.
    let anyUnhandled = false;
    for (const opId of unit.operations) {
      const opDag = opLookup.get(opId);
      if (!opDag) {
        anyUnhandled = true;
        continue;
      }
      if (opDag.type === 'tool-call') {
        const outcome = await deps.toolCallExec(opDag, dag);
        toolCallOutcomes.set(opId, outcome);
        if (!outcome.ok) {
          notes.push({
            level: 'error',
            text: `unit '${unit.id}': tool-call op '${opId}' (action '${opDag.action}') failed: ${outcome.error ?? 'unknown error'}`,
          });
        }
        continue;
      }
      if (opDag.type === 'automated' && opDag.action === 'guard') {
        continue; // handled by the automated-guard loop below
      }
      anyUnhandled = true;
    }

    if (anyUnhandled) {
      notes.push({
        level: 'warn',
        text: `unit '${unit.id}': one or more operations have no registered executor (only tool-call and automated-guard ops are wired) — marking those 'skipped', proceeding to milestone guard(s)`,
      });
    }
    // Default fill for any op NOT individually resolved above (unhandled
    // ones only — real tool-call outcomes and automated guards each
    // overwrite their own entry below, never regressing to a false
    // 'complete'). Deliberately not 'failed': a tool-call/guard-only unit
    // still deserves its milestone guard(s) to run (see `runGuards` below).
    opResultStatus = 'skipped';
  } else {
    // True guard-only milestone(s) (D-12): zero operations at all.
    opResultStatus = 'complete'; // vacuous — results[] below will be empty
    notes.push({
      level: 'info',
      text: `unit '${unit.id}' is guard-only (no operations) — skipping agent dispatch, running milestone guard(s) directly`,
    });
  }

  const results: DispatchResult[] = unit.operations.map((opId) => {
    const toolOutcome = toolCallOutcomes.get(opId);
    if (toolOutcome) {
      return {
        op_id: opId,
        status: toolOutcome.ok ? 'complete' : 'failed',
        guard_result: null,
        guard_output: null,
        guard_ran_at: null,
        tool_result: toolOutcome.ok
          ? (toolOutcome.result ?? null)
          : { error: toolOutcome.error ?? 'unknown error' },
      };
    }
    return {
      op_id: opId,
      status: opResultStatus,
      guard_result: null,
      guard_output: null,
      guard_ran_at: null,
      tool_result: null,
    };
  });

  // Only skip verification when the underlying dispatch itself never
  // completed — a 'skipped' (tool-call) or 'complete' (guard-only / real
  // success) unit still deserves a real guard run. Shared by the op-level
  // automated guards AND the milestone guards inside `runUnitGuards`.
  const runGuards = opResultStatus !== 'failed' && suspension === null;

  const guardRun = await runUnitGuards({
    deps,
    dag,
    snap,
    unitId: unit.id,
    milestoneSlugs: unit.milestones,
    operationIds: unit.operations,
    dispatchId,
    results,
    notes,
    runGuards,
    suspension,
    taskStatus,
    taskError,
  });

  const { guardOpIds, guardOutcomes, injectedSlugs } = guardRun;

  const completedAt = deps.clock();
  const entry: DispatchLogEntry = {
    id: dispatchId,
    kind: 'execution',
    // unit.provider.type ('anthropic'|'openai'|'claudecli') is a subset of
    // DispatchLogEntry.provider's union and is already threaded through from
    // dag.providers via resolveUnitProviderAndTokens — use it directly instead
    // of a blind literal (DEBT-DISPATCH-019). When the unit configures no
    // provider the agent is created provider-less and agent-mcp resolves one
    // from its session/host-default tiers (D-G(2)) — the dispatcher cannot see
    // which, so 'claudecli' here is only a log LABEL for that case, never a
    // behavioural default (an unresolved provider fails the task closed).
    provider: hasRealDispatch ? (unit.provider?.providerType ?? 'claudecli') : 'local',
    model: hasRealDispatch ? unit.model : null,
    agent: hasRealDispatch ? unit.agent_name : GUARD_EXEC_AGENT_LABEL,
    effort: unit.effort,
    started_at: startedAt,
    completed_at: completedAt,
    operations: [...unit.operations, ...guardOpIds],
    turns,
    results,
    notes,
    ...(suspension ? { suspension } : {}),
  };
  dag.dispatch_log.push(entry);

  return {
    summary: {
      unitId: unit.id,
      milestones: unit.milestones,
      agentName: unit.agent_name,
      taskId,
      taskStatus,
      suspension,
      dispatchLogEntryId: dispatchId,
      guardOutcomes,
    },
    injectedSlugs,
  };
}

// ---------------------------------------------------------------------------
// ── HITL reconciliation (03145a46 follow-up, 48b14ec1) ────────────────────────
// ---------------------------------------------------------------------------

/**
 * The MOST RECENT `dispatch_log` entry that touched each milestone. An entry
 * "touches" a milestone when it carries that milestone's synthesized
 * `<slug>.guard` op id, or an operation id belonging to the milestone.
 *
 * Used by `reconcileSuspendedUnits` to decide which milestones are CURRENTLY
 * parked at `awaiting_input`: only a suspension entry that is still the latest
 * entry for its milestone is reconciled (once a completion entry is appended,
 * it becomes the latest and the milestone is no longer considered parked).
 */
function latestEntryByMilestone(dag: DagJson): Map<string, DispatchLogEntry> {
  const opMilestone = new Map<string, string>();
  for (const op of dag.operations as OperationDag[]) {
    opMilestone.set(op.id, op.milestone);
  }
  const latest = new Map<string, DispatchLogEntry>();
  for (const entry of dag.dispatch_log) {
    const slugs = new Set<string>();
    for (const opId of entry.operations) {
      if (opId.endsWith('.guard')) {
        slugs.add(opId.slice(0, -'.guard'.length));
      }
      const milestone = opMilestone.get(opId);
      if (milestone) slugs.add(milestone);
    }
    for (const slug of slugs) latest.set(slug, entry);
  }
  return latest;
}

/**
 * Reconciles HITL-suspended milestones back into the DAG (03145a46 follow-up,
 * 48b14ec1). Runs BEFORE snapshot/optimize on every cycle so a resumed task's
 * completion is reflected in the same cycle's eligibility/completion derivation.
 *
 * For each milestone whose MOST RECENT `dispatch_log` entry carries a
 * `suspension`, polls the recorded task exactly ONCE (never loops — a cycle
 * must not block on a task that is still parked or in flight):
 *
 *   - `completed` → append a completion entry: the unit's operations are marked
 *     complete and its guards are RUN (via `runUnitGuards`), so the milestone's
 *     derived status leaves `awaiting_input` and progresses.
 *   - `failed`/`cancelled` → append a terminal-failure entry: operations failed,
 *     guards failed, and a correction milestone injected.
 *   - `awaiting_input`/`pending`/`running`/`waiting` → leave parked; a later
 *     cycle re-polls.
 *
 * Idempotent: once a completion/failure entry is appended it becomes the
 * milestone's latest entry (no `suspension`), so the next cycle does not
 * re-reconcile it.
 */
async function reconcileSuspendedUnits(
  dag: DagJson,
  resolved: ResolvedDeps,
  optimizerDeps: IOptimizerDeps
): Promise<{
  summaries: DispatchedUnitSummary[];
  injectedMilestones: string[];
  persisted: boolean;
}> {
  const summaries: DispatchedUnitSummary[] = [];
  const injectedMilestones: string[] = [];
  let persisted = false;

  const latestByMilestone = latestEntryByMilestone(dag);
  const opIdsInDag = new Set((dag.operations as OperationDag[]).map((o) => o.id));

  for (const [slug, original] of latestByMilestone) {
    const suspension = original.suspension;
    if (!suspension) continue;

    let polled: Awaited<ReturnType<IDispatchAgentRunner['poll']>>;
    try {
      polled = await resolved.runner.poll(suspension.taskId);
    } catch {
      // A transient MCP/poll failure (e.g. an unknown task id after a store
      // reset) must not abort the whole cycle and block all other work — leave
      // the milestone parked and retry on a later cycle.
      continue;
    }
    if (
      polled.status === 'awaiting_input' ||
      polled.status === 'pending' ||
      polled.status === 'running' ||
      polled.status === 'waiting'
    ) {
      // Still parked or in flight — leave it; a later cycle re-polls.
      continue;
    }

    // Reconstruct the unit's own operation ids (present in `dag.operations`)
    // and the milestone(s) it covers (from the synthesized `<slug>.guard`
    // ids). A packed multi-milestone unit yields every covered slug.
    const operationIds = original.operations.filter((id) => opIdsInDag.has(id));
    const milestoneSlugs = original.operations
      .filter((id) => id.endsWith('.guard'))
      .map((id) => id.slice(0, -'.guard'.length))
      .filter((s) => dag.milestones[s] != null);
    if (milestoneSlugs.length === 0) continue;

    const completed = polled.status === 'completed';
    const dispatchId = resolved.idFactory();
    const notes: DispatchNote[] = [];
    notes.push(
      completed
        ? {
            level: 'info',
            text: `reconciled dispatch ${dispatchId}: suspended task '${suspension.taskId}' for milestone(s) [${milestoneSlugs.join(', ')}] completed after resume — running guard(s)`,
          }
        : {
            level: 'warn',
            text: `reconciled dispatch ${dispatchId}: suspended task '${suspension.taskId}' for milestone(s) [${milestoneSlugs.join(', ')}] ended with status '${polled.status}' after resume${polled.error ? `: ${polled.error}` : ''} — marking operations failed, running milestone guard(s)`,
          }
    );

    const results: DispatchResult[] = operationIds.map((opId) => ({
      op_id: opId,
      status: completed ? 'complete' : 'failed',
      guard_result: null,
      guard_output: null,
      guard_ran_at: null,
      tool_result: null,
    }));

    // A usage-query failure is non-fatal: the completion/guard reconciliation
    // still proceeds with an empty turns[] rather than aborting the cycle.
    let turns: Turn[] = [];
    if (completed) {
      try {
        turns = reconcileTurns(await resolved.runner.queryTurns(suspension.taskId));
      } catch {
        turns = [];
      }
    }

    // Snapshot at reconcile time so guard-failure correction injection reads
    // current artifacts (any earlier reconcile this pass already mutated `dag`).
    const snap = resolved.optimizer.snapshot(dag, optimizerDeps);
    const guardRun = await runUnitGuards({
      deps: resolved,
      dag,
      snap,
      unitId: original.id,
      milestoneSlugs,
      operationIds,
      dispatchId,
      results,
      notes,
      runGuards: completed,
      suspension: null,
      taskStatus: polled.status,
      taskError: polled.error,
    });

    const entry: DispatchLogEntry = {
      id: dispatchId,
      kind: 'execution',
      provider: original.provider,
      model: original.model,
      agent: original.agent,
      effort: original.effort,
      started_at: original.started_at,
      completed_at: resolved.clock(),
      operations: [...operationIds, ...guardRun.guardOpIds],
      turns,
      results,
      notes,
    };
    dag.dispatch_log.push(entry);
    await persistRunChanges(resolved.client, dag);
    persisted = true;

    summaries.push({
      unitId: original.id,
      milestones: milestoneSlugs,
      agentName: original.agent,
      taskId: suspension.taskId,
      taskStatus: polled.status,
      suspension: null,
      dispatchLogEntryId: dispatchId,
      guardOutcomes: guardRun.guardOutcomes,
    });
    injectedMilestones.push(...guardRun.injectedSlugs);
  }

  return { summaries, injectedMilestones, persisted };
}

// ---------------------------------------------------------------------------
// ── Coordinated persistence (19e60859) ───────────────────────────────────────
// ---------------------------------------------------------------------------

/**
 * The document as this run last saw it ON DISK, per working copy. A cycle works
 * on an in-memory copy of dag.json for as long as its dispatched units run
 * (minutes), so persisting that copy wholesale would overwrite every edit
 * another writer landed meanwhile. Instead each persist computes the run's own
 * delta (working copy vs this baseline) and applies it to a freshly re-read
 * document inside the serializer's write-locked read-modify-write.
 */
const diskBaselines = new WeakMap<DagJson, DagJson>();

const cloneDag = (dag: DagJson): DagJson => JSON.parse(JSON.stringify(dag)) as DagJson;

/** Loads the run's private working copy and records what is on disk as its baseline. */
async function loadWorkingCopy(client: IDagClient): Promise<DagJson> {
  const onDisk = await client.load();
  const working = cloneDag(onDisk);
  diskBaselines.set(working, cloneDag(onDisk));
  return working;
}

/**
 * Persists only the run's own changes to `working` (19e60859). Peer edits made
 * to dag.json since the last load/persist are kept, not overwritten.
 */
async function persistRunChanges(client: IDagClient, working: DagJson): Promise<void> {
  const base = diskBaselines.get(working);
  if (!base) {
    throw new Error(
      'persistRunChanges: working copy has no disk baseline (it was not created by loadWorkingCopy)'
    );
  }
  // Snapshot first: the delta is computed inside the lock from this frozen copy,
  // and becomes the next baseline once it is on disk.
  const sent = cloneDag(working);
  await client.update((fresh) => mergeDagChanges(base, sent, fresh));
  diskBaselines.set(working, sent);
}

// ---------------------------------------------------------------------------
// ── Public API ───────────────────────────────────────────────────────────────
// ---------------------------------------------------------------------------

/**
 * Runs exactly one scheduling cycle: load -> RECONCILE any HITL-suspended
 * milestone whose task has since reached a terminal status (48b14ec1) ->
 * snapshot -> optimize -> dispatch every returned unit (with per-unit
 * persistence) -> return a `CycleResult`.
 *
 * Resumption is free: `client.load()` returns whatever was last persisted
 * (including every prior `dispatch_log` entry), so `snapshot()` derives
 * accurate `status`/`eligible` for every milestone before `optimize()` ever
 * runs — a milestone this function (or a prior process) already marked
 * complete is never re-selected (optimize.ts `selectPackableMilestones`
 * requires `status === 'pending'`).
 */
export async function orchestrateCycle(deps: OrchestratorDeps): Promise<CycleResult> {
  const resolved = await resolveDeps(deps);
  const dag = await loadWorkingCopy(resolved.client);

  const optimizerDeps: IOptimizerDeps = {
    bPerTier: resolved.bPerTier,
    contextWindowPerTier: resolved.contextWindowPerTier,
    fileSizes: resolved.plugins.io?.fileSizes,
    readFiles: resolved.plugins.io?.readFiles,
  };

  // 48b14ec1: reconcile any HITL-suspended milestone whose task has since been
  // resumed and reached a terminal status, BEFORE snapshot/optimize, so this
  // same cycle sees the reconciled completion (and the milestone leaves
  // `awaiting_input`). No-op when nothing is suspended.
  const reconciled = await reconcileSuspendedUnits(dag, resolved, optimizerDeps);

  const snap = resolved.optimizer.snapshot(dag, optimizerDeps);
  const units = resolved.optimizer.optimize(snap, optimizerDeps);

  if (units.length === 0) {
    const allComplete = Object.values(snap.milestones).every(
      (m) => m.status === 'complete' || m.status === 'skipped'
    );
    return {
      dispatched: reconciled.summaries,
      injectedMilestones: reconciled.injectedMilestones,
      persisted: reconciled.persisted,
      terminal: true,
      terminalReason: allComplete ? 'all-complete' : 'no-eligible-work',
    };
  }

  const dispatched: DispatchedUnitSummary[] = [...reconciled.summaries];
  const injectedMilestones: string[] = [...reconciled.injectedMilestones];
  let persisted = reconciled.persisted;

  for (const unit of units) {
    resolveUnitProviderAndTokens(unit, dag);
    // Session producer (FEAT-DISPATCH-SESSION-001, fa9d3079 / 03145a46): a
    // top-level `dag.session_id` stamps every unit that does not already carry
    // one, so `AgentMcpRunner.fire` forwards it and the unit runs as a
    // SESSIONED (non-ephemeral) task. A per-unit id still wins.
    if (unit.session_id == null && dag.session_id != null) {
      unit.session_id = dag.session_id;
    }
    try {
      const { summary, injectedSlugs } = await dispatchUnit(unit, dag, snap, resolved);
      dispatched.push(summary);
      injectedMilestones.push(...injectedSlugs);

      // Persist after EVERY unit (not just at cycle end) so a crash mid-cycle
      // never loses an already-completed unit's work on restart.
      await persistRunChanges(resolved.client, dag);
      persisted = true;
    } catch (err) {
      // Surface the agent-mcp error CODE (not just its message) when the
      // boundary rejected the unit — a fire-time policy rejection
      // (e.g. DELEGATION_NOT_ALLOWED) must be identifiable in dispatch_log
      // (backlog 4e829a08).
      let errMsg: string;
      if (err instanceof AgentMcpToolError) {
        errMsg = `[${err.code}] ${err.message}`;
      } else if (err instanceof Error) {
        errMsg = err.message;
      } else {
        errMsg = String(err);
      }
      const failId = resolved.idFactory();
      const failStartedAt = resolved.clock();
      const failCompletedAt = resolved.clock();
      const failEntry: DispatchLogEntry = {
        id: failId,
        kind: 'execution',
        provider: 'local',
        model: null,
        agent: unit.agent_name,
        effort: unit.effort ?? null,
        started_at: failStartedAt,
        completed_at: failCompletedAt,
        operations: [...unit.operations, ...unit.milestones.map((s) => `${s}.guard`)],
        turns: [],
        results: [
          ...unit.operations.map((opId) => ({
            op_id: opId,
            status: 'failed' as const,
            guard_result: null as GuardResult | null,
            guard_output: null as string | null,
            guard_ran_at: null as string | null,
          })),
          ...unit.milestones.map((slug) => ({
            op_id: `${slug}.guard`,
            status: 'failed' as const,
            guard_result: 'fail' as GuardResult,
            guard_output: `uncaught error: ${errMsg}`,
            guard_ran_at: failCompletedAt,
          })),
        ],
        notes: [
          {
            level: 'error',
            text: `unit '${unit.id}' failed with uncaught error: ${errMsg}`,
          },
        ],
      };
      dag.dispatch_log.push(failEntry);

      dispatched.push({
        unitId: unit.id,
        milestones: unit.milestones,
        agentName: unit.agent_name,
        taskId: null,
        taskStatus: null,
        suspension: null,
        dispatchLogEntryId: failId,
        guardOutcomes: unit.milestones.map((slug) => ({
          milestone: slug,
          guardResult: 'fail' as GuardResult,
          guardOutput: `uncaught error: ${errMsg}`,
          injectedCorrection: null,
        })),
      });

      // DEBT-DISPATCH-015: persist the failure entry NOW -- the try branch's
      // persistRunChanges above only runs on success, so without this, a failing unit
      // that is the LAST (or only) unit dispatched this cycle leaves its
      // failEntry sitting only in this function's local `dag` reference,
      // discarded the instant the function returns or throws. Must run
      // unconditionally, before the continueOnError check below, so the
      // forensic trace survives even when we are about to rethrow.
      await persistRunChanges(resolved.client, dag);
      persisted = true;

      if (!resolved.continueOnError) throw err;
    }
  }

  return {
    dispatched,
    injectedMilestones,
    persisted,
    terminal: false,
    terminalReason: null,
  };
}

/**
 * Drives `orchestrateCycle()` repeatedly, yielding each cycle's result, until
 * a cycle reports `terminal: true` or `deps.maxCycles` is reached (see
 * `OrchestratorDeps.maxCycles` for why that safety cap exists).
 */
export async function* orchestrate(deps: OrchestratorDeps): AsyncIterable<CycleResult> {
  const maxCycles = deps.maxCycles ?? DEFAULT_MAX_CYCLES;
  let count = 0;
  for (;;) {
    if (count >= maxCycles) {
      yield {
        dispatched: [],
        injectedMilestones: [],
        persisted: false,
        terminal: true,
        terminalReason: 'max-cycles-reached',
      };
      return;
    }
    count += 1;
    const result = await orchestrateCycle(deps);
    yield result;
    if (result.terminal) return;
  }
}
