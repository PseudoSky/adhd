# SEGMENTS: interactive dispatcher CLI plan (parent 6522a64c)

Interfaces: branch `plan-3a790b0e`, commits `da967599` (stubs) and `88261dc1` (live uids), based on main `6d594cad`.
Gate: `npx nx affected -t lint,typecheck,typecheck-spec` exits 0 on the interfaces alone.
Every stub throws `NOT_IMPLEMENTED: <uid> <symbol>`, the marker `red-record.mjs` recognizes. Red runs are recorded against `88261dc1`.

## Standing executor rules

- Never invoke `tsc` directly. Read type errors through the Nx target: `npx nx affected -t typecheck,typecheck-spec`.
- Never pass `--skip-nx-cache` in any form, including `--skip-nx-cache=false`, and never set `NX_SKIP_NX_CACHE`.
- A targeted `nx test <project>` skips downstream dependents. The hook allows it with a warning (DEBT-PROCESS-AFFECTED-TEST-001), so use `npx nx affected -t test`. Run a single project's vitest config only for a leaf package with zero dependents.
- Commit only explicit paths: `git commit -m "<message>" -- <paths>`.
- Never run `git stash`, `git reset --hard`, `git clean`, or `git add -A`.
- A test's fidelity-gap header key is exactly `gap:`. Tier `P`, `H` or `X` headers need `gap: This cannot be observed at tier <T-1> because <concrete property>.` (H3).

## Rules for the fan-out

- **Disjoint ownership.** Within one parallel group no two segments own the same file. Three files are hotspots and stay serial across groups:
  - `dispatch-orchestrator/src/lib/orchestrator.ts`
  - `dispatch-cli/src/lib/core.ts`
  - `dispatch-cli/bin/cli.ts`
- **Session command table.** `entrypoint/dispatch-cli/src/lib/session/commands.ts` is created by SEG-14.
  - A later segment adds one table line for its own handler and never edits the other lines.
  - Those one-line edits land through the dispatcher's single committer, in group order.
- **Port members.** New port members are merged into the concrete runners only by SEG-08. `IDagSerializer` absorbs `update` only in SEG-04, and `IDagClient` gains `update(mutator, opts?)` only in SEG-11.
- **Uids.** Superseded uids redirect: af826533→93170c10, b6b1f7d8→32d5fc6f, e931ca11→3b847644, 6b23929b→f4ceea85. Cite the live uid.
- **Tests.**
  - Tier S means a pure unit, with no subprocess.
  - E-lane tests (`E:` in the table) are real-process suites. Their file is `<project>/test/e2e/**/*.e2e.ts` (ADR-0009 D2), and the header tier is `P`, `H` or `X` because `E` is not a valid header tier (H2). Every package family uses this name, including dispatch (`dispatch-*`, `dispatch-cli`) and agent (`agent-*`, `agent-mcp`). No `*.e2e.test.ts` file exists in the repo. Tests that drive real agent-mcp plus the fake Anthropic SSE server (32d5fc6f) use an isolated cwd and a fake HOME, and run in the `e2e` lane.
  - A dispatch-orchestrator e2e needs an `e2e` target in `packages/dispatch/dispatch-orchestrator/project.json` first. It has none today.
  - No sleeps. Wait on latches or bounded deadlines, and inject clocks.
  - Red run: run the test against the stub commit, then cite the failed assertion or the `NOT_IMPLEMENTED` throw.
  - Every test has a header carrying: failure mode, tier, item and AC, red run.
  - Test authorship is separate: test-author writes the tests and the implementer never edits them.

## Segment table

| Seg | Uid | Files owned (disjoint within group) | Implements | Tests (tier, red run) | Depends on | Group |
|---|---|---|---|---|---|---|
| SEG-01 | 5ee17367 | `dispatch-base-spec/src/lib/validate.ts`, `dag-v5.schema.json`, `src/lib/migrate.ts` | Null-safe validate/eligible/status inputs. Schema adds `routing`, `source`, `suspension`, `task_id` (closes the schema drift); `routing.agent === agent` is validated | S: crash fixture dag.json goes red on the stub/main; schema accepts the new fields | none | G0 |
| SEG-02 | 93170c10 (filter part) | `dispatch-base-spec/src/lib/routing.ts` | `deriveToolGrant`, `routingCandidates` | S: lane → grant matrix; rejected-with-missing; `exclude`. Red: NOT_IMPLEMENTED | none (H2 grant mapping) | G0 |
| SEG-03 | be1e6ef3 | `dispatch-core-client/src/lib/authoring.ts` (exports `detectCycle` from base-spec only via SEG-01's file, so SEG-03 waits on SEG-01 for that export or keeps a local wrapper) | `createEmptyDag`, `applyDagEdit`, `DagEditError` codes | S: one case per DagEdit variant and per error code; purity (input frozen). Red: NOT_IMPLEMENTED | SEG-01 (detectCycle export) | G1 |
| SEG-04 | 91f591cf, ade520c9 (client part) | `dispatch-core-client/src/lib/update.ts`, `serializer.ts`, `client.ts`; `dispatch-serializer-json/src/write-lock.ts`, `src/index.ts` | Write lock (distinct path, bounded wait, dead-pid reclaim, reentrancy refused); `createCoordinatedJsonFileSerializer`; `DagClient` drops the cached `_dag` write; `update` folds into `IDagSerializer` (fakes updated by test-author) | S: mutator purity, NestedUpdateError, timeout. E: two processes run concurrent `update()` with a latch and both edits land; kill -9 holder then reclaim. Red: NOT_IMPLEMENTED | none | G0 |
| SEG-05 | 32d5fc6f | Shared loopback fixture (test-author scope). Proposed location: `tools/nx-plugins/test/fixtures/fake-anthropic/` (existing package, no new package; see H8). Plus the env-path e2e in `entrypoint/agent-mcp/test/e2e/<name>.e2e.ts` (ADR-0009 D2; `src/` never holds tests) | 32d5fc6f AC1–AC4: scripted reply queue (text or `tool_use`, e.g. `builtin__request_human_input`), scripted usage, hold-open latch, request log and count, price-seed model id, loopback price feed | AC1 e2e asserts path `/v1/messages`; AC2 red against pre-d6c5caea config (`/v1/v1/messages`) | none | G0 |
| SEG-06 | 17eee8c6 | `agent-mcp/src/pricing/pull.ts`, `pricing/service.ts`, agent-mcp config typing (not `src/index.ts` beyond one wiring line) | Price-feed endpoint as typed config (no on/off toggle, arch-review r5 c5db57f8) | S: config typing. E: endpoint pointed at the fake serves deterministic prices; no outbound request | SEG-05 (E part) | G0 (S) / G1 (E) |
| SEG-07 | b629c8c6 (resume spec S-C) | `agent-engine-orchestrator/src/engine/orchestrator.ts` (suspend site ~2051), `src/validation/task.ts` (`taskEventTypeSchema`), `TaskEventType` in agent-base-types, the agent-store-runtime `task_events.type` enum, a new agent-mcp `task_holds` tool file plus its registration line in `server.ts`, and a process-start UUID | Producer side of the contract pinned in `session-ports.ts`: event `'TASK_SUSPENDED'` with payload `{resumeToken, question}`; tool `task_holds` (no args) → `TaskHoldsResponseWire {instanceId, pid, holds: HeldSuspensionWire[]}`; `instanceId` is a UUID made once per process, never the pid | S: the event row is written on suspend, with all three enums in step. E: real agent-mcp + SEG-05 fake scripts a HITL `tool_use`; `task_holds` lists it; a restarted child reports a new `instanceId` and empty holds. Red: event or tool missing | SEG-05 (E part) | G0 (S) / G1 (E) |
| SEG-08 | cd33eab3, e04a69e8 (meter part), S-B | `dispatch-orchestrator/src/lib/agent-runner.ts`, `src/test/helpers/mock-agent-runner.ts`, `src/lib/session-ports.ts` | `AgentMcpRunner` and `MockAgentRunner` implement `ISessionAgentRunner`: `usage()` via `usage_query`, `IAgentControlPort`, `reconnect`/`close`; dead child reconnects | S: mock conformance. E: kill the child mid-session, the next call reconnects; `usage()` matches `usage_query`; `instanceId` read from `task_holds`, stable per child and new after a reconnect. Also decides whether `usage` folds into `IDispatchAgentRunner` (it then updates the test-author fakes through test-author) | SEG-07, SEG-05 | G1 |
| SEG-09 | e04a69e8 (guard part) | `dispatch-orchestrator/src/lib/caps.ts` | `createRunGuard`: turns/cost/wall caps, `unpriced` fail-closed | S: each CapKind trips at the boundary with an injected clock and meter. Red: NOT_IMPLEMENTED | none | G0 |
| SEG-10 | b629c8c6 (pure part) | `dispatch-orchestrator/src/lib/suspensions.ts` | `parkedSuspensions`, `classifySuspension` | S: live/held-elsewhere/orphaned matrix with injected `pidAlive`. Red: NOT_IMPLEMENTED | SEG-01 | G1 |
| SEG-11 | ade520c9 (orchestrator part) | `dispatch-orchestrator/src/lib/orchestrator.ts` [hotspot token 1]; `dispatch-core-client/src/lib/client.ts`, `update.ts`, `index.ts`; the IDagClient fakes (test-author scope); `dispatch-serializer-json/src/write-lock.ts`; `dispatch-base-spec/src/lib/live-conflicts.ts` (new), `types.ts`, `dag-v5.schema.json`, `index.ts` | `IDagClient.update(mutator, opts?)` is DagClient's `commit()` path made public, with `DagUpdateOptions.owner` set to the run id. `findLiveConflicts(before, next, {ownerRunId, pidAlive})` runs inside `criticalSection` after the mutator and throws `PlanConflictError`. `MilestoneDag.live` is an optional nullable `{runId, pid}` field that marks a live milestone; a dead-pid marker is ignored, and the owning run's own delta is exempt. Run writes become delta `DagMutator`s through `update()`. `saveDag` is unchanged; a new `createDag(dag)` throws `DagAlreadyExistsError`. A zero-milestone plan terminates `no-eligible-work`. | S: `findLiveConflicts` matrix with injected `pidAlive` (a live marker blocks, a dead pid passes, the owner's delta is exempt); `createDag` on an existing file throws; a zero-milestone plan terminates `no-eligible-work`. E: run + concurrent session edit with a latch: both edits land, and an edit touching a live milestone is refused with `PlanConflictError`. Red: red against stub commit `1bf8fcf4d` on `feat/seg11-writes` (interface stubs for `IDagClient.update`, `createDag`, `MilestoneDag.live`, `findLiveConflicts`, each throwing `NOT_IMPLEMENTED: ade520c9 <symbol>`); every failure is an assertion or the `NOT_IMPLEMENTED` throw, never a missing-export or compile error; lost edit on main | SEG-01, SEG-04 | G1 |
| SEG-12 | 7583e7cf (SEG-12 contract), b629c8c6 → c762a374 (S-D), f4ceea85 | `dispatch-orchestrator/src/lib/orchestrator.ts` [hotspot token 2], `src/lib/terminal.ts` | Stamp `task_id` + `holder` (runner `instanceId`, pid) in `reconcileSuspendedUnits`; permission gate allow/deny/ask before fs/shell/git; `onMilestoneTerminal` called after commit, outside the lock, failures collected; run guard checked between fires | S: gate decisions; callback failure is reported and the DAG write is kept. E: HITL suspend records holder + task_id | SEG-11, SEG-09, SEG-08 | G2 |
| SEG-13 | 432c9933, 3adf552b, ac0c1364 | `dispatch-cli/src/lib/core.ts` [hotspot], `bin/cli.ts` (run command only) | Close the runner on every exit path; debug dir resolved lazily; lock-free `CycleEntry`; `run` loops `orchestrate()` to terminal under one run-lock span with cap flags (`parseRunOptions` in `session/run-options.ts`) | S: `parseRunOptions` matrix; debug dir follows cwd at call time. E: live run with fake leaves no agent-mcp child (pid check); a cap trip stops firing | SEG-08, SEG-09, SEG-11 | G2 |
| SEG-14 | 6afff610, 3b715df2 | `dispatch-cli/src/lib/session/types.ts`, `stores.ts`, new `session/commands.ts`, `session/repl.ts`, `bin/cli.ts` (session command only, after SEG-13 lands) | REPL + one-shot dispatch over pure handlers; `new`/`open`/`show`/`add`/`dep`/`run`/`step`/`quit`; `--sandbox [dir]` four-store resolution + banner; empty-plan start | S: `tokenizeLine`, `resolveStores`, banner text, handler parse. E: `--sandbox --live --yes` session vs fake: four-store sentinel with a negative control, secrets survive, agent-mcp version pin refuses a major mismatch | SEG-03, SEG-04, SEG-13 | G3 |
| SEG-15 | 93170c10 (session part) | `dispatch-cli/src/lib/session/routing.ts`, `session/cmd-route.ts` (+1 line in `commands.ts`) | `route` manual/`--auto`, `router init`, selector request/reply, dry "unscored" | S: `buildSelectorRequest` carries `router-v1`; `parseSelectorReply` rejects a non-eligible agent. E: `route --auto --live --yes` with the fake router reply writes `routing` and `tool_grant`; a missing router prints the `router init` command and writes nothing | SEG-02, SEG-14, SEG-08 | G4 |
| SEG-16 | b629c8c6 (session part) | `dispatch-cli/src/lib/session/hitl.ts`, `session/cmd-hitl.ts` (+1 line) | `inbox`, `answer`, `events`; refuses held-elsewhere/orphaned | S: `resumeCommandFor` quoting. E: fake model triggers HITL, `inbox` lists the question, `answer` resumes to completion; a restarted child marks it orphaned and refuses | SEG-10, SEG-12, SEG-14, SEG-07 | G4 |
| SEG-17 | b7c4bf6e | `dispatch-cli/src/lib/session/materialize.ts`, `session/cmd-from-backlog.ts` (+1 line), backlog adapter file | `from-backlog <plan>`; write-back as `OnMilestoneTerminalFn` (idempotent, reported) | S: materialize from a fixture plan (blocks become depends_on; resolved children skipped). E: `--sandbox` backlog namespace transitions on terminal; a repeat is a noop | SEG-03, SEG-12, SEG-14, H5 | G4 |

## Parallel groups

- **G0, start now:** SEG-01, 02, 04, 05, 09, plus the S parts of SEG-06 and SEG-07. They own disjoint files. The E parts of SEG-04, 06 and 07 run once SEG-05 lands. SEG-04's E test needs no model, so it stays in G0.
- **G1:** SEG-03 (after 01), SEG-08 (after 07 and 05), SEG-10 (after 01), SEG-11 (after 01 and 04), and the E parts of SEG-06 and SEG-07. These are disjoint from each other.
- **G2:** SEG-12 and SEG-13.
  - SEG-12 holds orchestrator.ts and SEG-13 holds core.ts, so their files are disjoint.
  - SEG-13 must not edit orchestrator.ts.
- **G3:** SEG-14.
- **G4:** SEG-15, 16, 17. Each owns its own session files and adds its own line to `commands.ts`.

## Gated: do not start until a human decision lands

| Item | Blocked on | Why |
|---|---|---|
| 7da11874 (in-process runner) | 3b847644 (ADR-0001 D4), ce7ffc4e | Running the engine in process puts better-sqlite3 into dispatch-cli and needs the composition-root package |
| 9be8e522 (revision field / StaleDagError) | 3b847644 (D4) | Revision semantics for writers that bypass `update()` depend on the D4 persistence ruling |
| ce7ffc4e (composition-root package and engines floor) | owner package approval | It would be a new package. No interface here needs it: `ISessionAgentRunner` keeps it as a drop-in |
| 70e61986 (dispatch-tools package) | owner package approval | New package. `applyDagEdit` (SEG-03) is the reusable core it would wrap, so no interface needs the package |
| a9904f8e (`new <goal>` NL authoring) | none for interfaces | It sits after SEG-14 and SEG-03. It is not in this fan-out |

## Human decisions needed (these do not block G0; numbering follows spec-routing-resume.md)

- **H1 (orphaned suspensions: refuse-only, `answer --abandon` → `task_cancel`, or resume-and-fail).** The spec recommends `--abandon`. It gates SEG-16.
- **H2 (the `deriveToolGrant` mapping table).** It gates SEG-02.
- **H3 (who makes session units sessioned).** The options are that the session stamps `dag.session_id`, or that the runner opens one agent-mcp session per agent. Without either, HITL cannot be reached. It gates SEG-14 and SEG-16.
- **H4 (milestones with no lane).** Either they are `unfiltered`, so every agent is a candidate, or `--auto` requires a lane. It gates SEG-02 and SEG-15.
- **H5 (whether the new run preflight also applies to one-shot `run`).** It gates SEG-13 and SEG-15.
- **H6 (scope widening).** b629c8c6 now spans agent-engine-orchestrator (SEG-07) and dispatch-orchestrator (SEG-10 and SEG-12). This needs ratification. It gates SEG-07.
- **H7 (whether `agent_create` `systemPrompt` survives `compileAgent()`).** If it does not, `router init` has to write through the prompt registry. It gates SEG-15.
- **H8 (shared-fixture location).** The proposal is `tools/nx-plugins/test/fixtures/fake-anthropic/`, an existing package that agent-mcp and dispatch-cli e2e tests can both reach. The alternative is a new test-support package, which needs approval. It gates SEG-05.
- **H9 (b7c4bf6e, formerly 230994f1 (a)).** Backlog write-back on live runs only, or on dry runs under `--sandbox` as well. It gates SEG-17.
- **D4 (3b847644), ce7ffc4e and 70e61986.** See the gated table above.

## Deliberate deviation

The request asked for `usage(taskId)` *on* `IDispatchAgentRunner`. It is on a separate interface, `IDispatchAgentMeter`, composed into `ISessionAgentRunner`.

Adding a required member to `IDispatchAgentRunner` would break the spec-file fakes that test-author owns (`StuckRunner` in `orchestrator.spec.ts`, the cast in `liveness.spec.ts`). That breakage would turn `typecheck-spec` red on the interface commit. SEG-08 decides whether to fold `usage` in, together with test-author.
