# dispatch-orchestrator

This library was generated with [Nx](https://nx.dev).

## Liveness and process guards

- **Liveness heartbeats** — `OrchestratorDeps.liveness = { deadlineMs, nowMs? }`. Every dispatched
  task is registered with a `LivenessMonitor`; each answered poll is a heartbeat. A task whose polls
  stop answering for longer than `deadlineMs` after its last heartbeat is marked dead and its unit
  failed (`PollOutcome.dead`) instead of polling to the full `poll.timeoutMs`. `nowMs` is injectable,
  so the deadline is provable without sleeping.
- **Duplicate-dispatch guard** — `acquireDispatchLock(lockPath, identity)` refuses
  (`DuplicateDispatchError`) a second live holder of the same identity, across processes (exclusive
  file create + owner-pid liveness; a dead owner's lock is reclaimed). `dispatch run` takes one per dag file.
- **Child reaper** — `ChildReaper({ maxRssBytes?, idleMs?, nowMs?, rssBytesOf?, kill? })` reaps tracked
  children over the resident-memory ceiling or idle past the deadline on `sweep()`.

## AgentMcpRunner reconnects when the agent-mcp child dies

`AgentMcpRunner` spawns one agent-mcp child over stdio and keeps it for the life of the runner. When the
child exits (crash, kill, transport close) the runner drops it, and the **next** call spawns a fresh child
through the same factory, so it gets the same env, cwd and stores and the session's state is not split.

- **One reconnect, then a typed error.** If the reconnect fails, or a retried read dies again, the call
  rejects with `AgentMcpUnavailableError` carrying `tool`, `exitCode`, `signal` and `stderrTail` (the last
  4 KiB of the child's stderr). It never loops and never hangs.
- **No duplicated billed call.** A call that dies mid-flight is re-sent only when it is a read-only tool
  (`agent_read`, `agent_list`, `result`, `task_list`, `task_events`, `usage_query`, `session_list`,
  `pricing_history`, `guide`). Anything else (`task`, `tasks_batch`, `agent_create`, `agent`, ...) may
  already have run in the child, so it is **not** re-sent: it rejects with `AgentMcpUnavailableError` with
  `callMayHaveExecuted: true`, and the caller decides. A background task already running when the child
  died is never re-fired by the reconnect; read it back with `poll()`.
- **Observing exits.** `onChildExit: (info) => void` in `AgentMcpRunnerConfig` is called once per child
  that ends with `{ exitCode, signal, stderrTail }` (not for the runner's own `close()`).
  `runner.childPid` is the live child's pid.
- An injected `clientFactory` client may implement the optional `onExit` and `pid` members of
  `IMcpToolClient`; without them a dead client is detected when a call rejects as a closed transport.

Proofs: `test/unit/agent-runner-reconnect.spec.ts` (policy, over a fake client that can die) and
`test/e2e/agent-runner-reconnect.e2e.ts` (the real built agent-mcp killed under a live runner; run with
`nx run dispatch-orchestrator:e2e`).

## Building

Run `nx build dispatch-orchestrator` to build the library.

## Running unit tests

Run `nx test dispatch-orchestrator` to execute the unit tests via [Vitest](https://vitest.dev/).
