/**
 * api.ts — the apigen extraction surface for dispatch-cli.
 *
 * Plain, JSDoc'd async functions ONLY — no interfaces, no class instances, no
 * function-typed parameters. `@adhd/apigen` (see `generate-cli` in
 * `project.json`) reads exactly this file (ts-morph + ts-json-schema-generator)
 * to derive a JSON Schema per export and project it to a Commander CLI (one
 * `.command()` per export, flags derived from each schema's `data.properties`).
 * A parameter typed as an interface with methods (an injected runner, a
 * client) is not JSON-Schema-representable — every real dependency wire-up
 * lives in `./lib/core.ts` instead, which this file calls into.
 *
 * This CLI does no business logic of its own — it is a thin command router
 * over the real dispatch-production stack: `@adhd/dispatch-base-spec` (validation),
 * `@adhd/dispatch-core-client` + `@adhd/dispatch-serializer-json` (dag I/O),
 * `@adhd/dispatch-core-optimizer` (snapshot/optimize), and
 * `@adhd/dispatch-orchestrator` (the scheduling cycle + agent-mcp runner).
 *
 * See docs/plan/dispatch-completion/superseded/dispatch-production/dag.json milestones["cli"] (ops cli.1,
 * cli.2) for the shape contract this file implements.
 *
 * TWO command routers exist for THIS SAME contract: the apigen-generated one
 * (`generate-cli` target -> dist/packages/dispatch/dispatch-cli/cli/cli.ts;
 * currently correct for `eligible`/`status` only — see `run`'s JSDoc below
 * for the documented apigen-core/apigen-logical bug affecting the other
 * five) and `../bin/cli.ts` (a hand-written fallback, fully working, the one
 * this package's tests actually spawn and the one meant for real use today).
 * Both read this file and only this file — it remains the single contract.
 */

import type { DagSnapshot, DispatchUnit, ValidationResult } from '@adhd/dispatch-base-spec';
import type { CycleResult } from '@adhd/dispatch-orchestrator';
import {
  buildProductionAgentMcpRunner,
  calibrateCore,
  eligibleCore,
  optimizeCore,
  runCycleCore,
  snapshotCore,
  statusCore,
  validateCore,
  type CalibrationResult,
  type MilestoneStatusEntry,
} from './lib/core.js';
import {
  importClaudeAgents,
  type IImportAgentsResult,
} from './lib/import-agents.js';
import { printStoreBanner, resolveStoresFromArgs } from './lib/stores.js';

/**
 * Validates a plan `dag.json` against `@adhd/dispatch-base-spec`'s structural
 * validator (`validateDagJson`). Read-only — never mutates the dag.
 *
 * Via the apigen-GENERATED CLI this currently crashes (see `run`'s JSDoc for
 * the documented apigen-core/apigen-logical bug); works via `../bin/cli.ts`.
 *
 * @param dagPath - Path to the plan's `dag.json`.
 */
export async function validate(dagPath: string): Promise<ValidationResult> {
  return validateCore(dagPath);
}

/**
 * Computes a fresh `DagSnapshot` for `dagPath`: a real `DagClient` load, then
 * `@adhd/dispatch-core-optimizer`'s `snapshot()` using cold-start B / context-window
 * defaults (no calibration file is consulted). Read-only.
 *
 * Via the apigen-GENERATED CLI this currently crashes (see `run`'s JSDoc for
 * the documented apigen-core/apigen-logical bug); works via `../bin/cli.ts`.
 *
 * @param dagPath - Path to the plan's `dag.json`.
 */
export async function snapshot(dagPath: string): Promise<DagSnapshot> {
  return snapshotCore(dagPath);
}

/**
 * Computes the next batch of `DispatchUnit`s the greedy optimizer would pack
 * right now: `snapshot()` followed by `optimize()`. Read-only — does not
 * dispatch anything.
 *
 * Via the apigen-GENERATED CLI this currently crashes (see `run`'s JSDoc for
 * the documented apigen-core/apigen-logical bug); works via `../bin/cli.ts`.
 *
 * @param dagPath - Path to the plan's `dag.json`.
 */
export async function optimize(dagPath: string): Promise<DispatchUnit[]> {
  return optimizeCore(dagPath);
}

/**
 * Lists milestone slugs eligible for dispatch right now: own `pending` gate
 * open, and every dependency complete per `dispatch_log`
 * (`DagClient.getEligibleMilestones`). Read-only.
 *
 * @param dagPath - Path to the plan's `dag.json`.
 */
export async function eligible(dagPath: string): Promise<string[]> {
  return eligibleCore(dagPath);
}

/**
 * Per-milestone status report derived from the current snapshot plus
 * `dispatch_log`: `status` (the snapshot's derived milestone status),
 * `loggedOperationIds` (this milestone's own operation ids with at least one
 * recorded dispatch_log result), and `tokensEstimated`/`tokensActual`
 * (carried straight from the snapshot). Read-only.
 *
 * When a milestone's `status` is `awaiting_input` (a sessioned HITL task
 * suspended via `request_human_input`), the entry additionally carries
 * `awaitingInput: { taskId, resumeToken }` — pass those to agent-mcp's
 * `task_resume` to release the suspension (03145a46).
 *
 * @param dagPath - Path to the plan's `dag.json`.
 */
export async function status(dagPath: string): Promise<Record<string, MilestoneStatusEntry>> {
  return statusCore(dagPath);
}

/**
 * Runs exactly one `@adhd/dispatch-orchestrator` scheduling cycle against
 * `dagPath`: snapshot -> optimize -> dispatch every returned unit -> persist
 * (one `dispatch_log` entry appended per dispatched unit).
 *
 * `dryRun` (default `true`) selects the execution backend:
 *   - `true` (default): `MockAgentRunner` — no network, no cost, fully
 *     deterministic. Safe to run unattended, including in tests/CI.
 *   - `false`: a real `AgentMcpRunner` spawning `npx -y @adhd/agent-mcp` —
 *     THIS IS A PAID BOUNDARY. Every dispatched unit fires a real, billed
 *     model call. NOT exercised by this package's default-running tests.
 *
 * A DEFAULT VALUE, not a `?` optional marker: ts-json-schema-generator
 * represents `dryRun?: boolean` as `anyOf: [null, boolean]`, which the
 * cli-output plugin's `isBoolean` check (`schemaProps[param]?.type ===
 * 'boolean'`) doesn't recognize — the generated flag falls back to a
 * value-taking `--dry-run <dry-run>`. `dryRun = true` (default value, type
 * inferred) extracts as a clean `{ type: 'boolean' }` (still absent from
 * `required`), which DOES project to a presence-only `--dry-run` flag.
 * Verified empirically via `--type jsonschema` on both shapes during the cli
 * milestone build.
 *
 * GENERATED-CLI STATUS: `run` (like `validate`/`snapshot`/`optimize`/
 * `calibrate`) currently crashes through the apigen-GENERATED CLI —
 * `Error: [apigen-logical] $ref "#/definitions/<type>" cannot be resolved in
 * run-mode` — a genuine apigen-core/apigen-logical bug (zod, reachable
 * transitively via this module's `AgentMcpRunner` import chain into
 * `@modelcontextprotocol/sdk`, corrupts ts-json-schema-generator's shared
 * definitions registry for unrelated primitive types). NOT the cli-output
 * plugin, and out of this milestone's authorized scope to fix — see
 * `../../bin/cli.ts` for the authorized fallback (a hand-written thin
 * Commander wrapper calling this file directly) and the cli milestone
 * completion report for the full diagnosis (BACKLOG-destined).
 * `bin/cli.ts` — the CLI actually shipped and tested by this package — uses
 * Commander's native `--no-dry-run` negation, so it CAN reach `dryRun:
 * false` from the command line (unlike the apigen-generated projection,
 * which only ever supports presence-only boolean flags).
 *
 * @param dagPath - Path to the plan's `dag.json`. Mutated in place when the
 *   cycle does real work (a `dispatch_log` entry is appended and persisted).
 * @param dryRun - See above. Optional, defaults to `true`.
 * @param allowedFsActions - FEAT-DISPATCH-GOVERNANCE-001: `OperationAction`
 *   names (e.g. `["fs.delete"]`) permitted to actually execute their
 *   destructive `fs.*` tool-call op this cycle. Optional, defaults to `[]` —
 *   every `fs.move`/`fs.delete`/`fs.scaffold`/`fs.edit` op is denied by
 *   policy unless explicitly listed here. See `bin/cli.ts`'s `--allow-fs`.
 * @param toolsRoot - BUG-DISPATCH-CLI-TOOLSROOT-001: filesystem root
 *   `fs.move`/`fs.delete`/`fs.scaffold`/`fs.edit` ops are confined to (a path
 *   escaping this root is rejected before it is ever touched). Optional,
 *   defaults to `process.cwd()` — see `bin/cli.ts`'s `--tools-root`.
 * @param sandbox - 3b715df2: a directory. Opt-in (`--sandbox [dir]`): the
 *   spawned agent-mcp opens its agents and registry stores under it, backlog
 *   uses `--namespace sandbox`, and no memory server is attached. Absent ⇒ the
 *   production stores, as always. Only a live (`dryRun: false`) run uses it.
 * @param memory - Memory MCP endpoint to attach under `sandbox`. Refused
 *   without `sandbox`.
 */
export async function run(
  dagPath: string,
  dryRun = true,
  allowedFsActions: string[] = [],
  toolsRoot?: string,
  sandbox?: string,
  memory?: string
): Promise<CycleResult> {
  // A live run names the stores it is about to write to, before it writes.
  const stores = dryRun ? undefined : resolveStoresFromArgs(sandbox, memory);
  if (stores) printStoreBanner(stores);
  return runCycleCore(dagPath, dryRun, undefined, allowedFsActions, toolsRoot, stores);
}

/**
 * Fires a trivial "null task" against a real `AgentMcpRunner` (`npx -y
 * @adhd/agent-mcp`) to measure a baseline per-tier token cost ("B" — see
 * `@adhd/dispatch-orchestrator`'s `DEFAULT_B_PER_TIER`), then merges the
 * measurement into `~/.adhd/dispatch-calibration.json` (keyed by model tier,
 * preserving any other tiers already recorded there).
 *
 * THIS IS A PAID BOUNDARY: every call fires one real, billed model call. NOT
 * exercised by this package's default-running tests, which call
 * `calibrateCore` directly with an injected `MockAgentRunner` and a path
 * under `tmp/dispatch-cli/` instead.
 *
 * Via the apigen-GENERATED CLI this currently crashes (see `run`'s JSDoc for
 * the documented apigen-core/apigen-logical bug); works via `../bin/cli.ts`
 * (both PAID either way — the CLI wrapper choice doesn't change that).
 *
 * @param modelTier - One of `'Haiku' | 'Sonnet' | 'Opus'` (validated at
 *   runtime — any other value throws).
 * @param sandbox - 3b715df2: opt-in sandbox directory (`--sandbox [dir]`). The
 *   agent stores and the calibration file live under it. Absent ⇒ production
 *   (`~/.adhd/dispatch-calibration.json`).
 * @param memory - Memory MCP endpoint to attach under `sandbox`. Refused
 *   without `sandbox`.
 */
export async function calibrate(modelTier: string, sandbox?: string, memory?: string): Promise<CalibrationResult> {
  const stores = resolveStoresFromArgs(sandbox, memory);
  printStoreBanner(stores);
  // Calibration mints a synthetic null-task agent (`dispatch-cli-calibration-*`)
  // that is never registered, so it must opt INTO create-if-missing (backlog
  // f1dbd0f2). A DAG dispatch, by contrast, must NOT auto-create its agents.
  return calibrateCore(
    modelTier,
    () => buildProductionAgentMcpRunner(process.env, { createAgentsIfMissing: true, stores }),
    stores.calibrationPath
  );
}

/**
 * Imports Claude Code subagent personas from `dir` (e.g. `~/.claude/agents` —
 * every `*.md` is YAML frontmatter (`name`/`description`/`model`, …) followed
 * by its system-prompt body) into the agent-mcp registry: `agent_read` each,
 * `agent_create` on a miss, `agent_update` on a hit. Idempotent.
 *
 * NOT a paid boundary — only `agent_read`/`agent_create`/`agent_update` are
 * called; no task is dispatched, so no model call is made. It does spawn a
 * real `AgentMcpRunner` (`npx -y @adhd/agent-mcp`).
 *
 * @param dir - Directory containing persona `*.md` files.
 * @param sandbox - 3b715df2: opt-in sandbox directory (`--sandbox [dir]`). The
 *   personas are written to a registry under it, with the sandbox server list.
 *   Absent ⇒ the production registry, as always.
 * @param memory - Memory MCP endpoint to attach under `sandbox`. Refused
 *   without `sandbox`.
 */
export async function importAgents(dir: string, sandbox?: string, memory?: string): Promise<IImportAgentsResult> {
  const stores = resolveStoresFromArgs(sandbox, memory);
  printStoreBanner(stores);
  const runner = buildProductionAgentMcpRunner(process.env, { stores });
  try {
    return await importClaudeAgents(dir, runner, {
      // The same server list the runner stores on a dispatch-created agent.
      mcpServers: stores.mcpServers,
    });
  } finally {
    await runner.close();
  }
}
