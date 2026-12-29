# @adhd/agent-engine-orchestrator

Orchestration engine for @adhd/agent-mcp. Implements the core agent execution loop, provider adapters, message windowing, tool calling, and delegation supervision.

**Status:** Core engine (shipped v0.0.1)  
**Package:** `npm install @adhd/agent-engine-orchestrator`  
**Consumers:** `@adhd/agent-mcp` (primary)

## What it does

- **Agent orchestration loop** — coordinates model calls, tool execution, message history, and task completion
- **Provider adapters** — normalizes the three real provider types — `anthropic`, `openai` (which also covers OpenAI-compatible endpoints such as DeepSeek via an explicit `baseURL`), and `claudecli` (subprocess) — to a unified interface. There is no separate `deepseek` or `gemini` adapter.
- **Context management** — implements append-only message history with intelligent collapse (2.0.2+)
- **Token accounting** — provider-neutral usage tracking with cache-aware fields
- **Cost provenance** — `UsagePlugin` prices each turn as of its own instant and records `response_model`, `cost_basis`, `pricing_ref` and `cost_status`; `usage_query` supports `group_by: "response_model"` and reports `priced_cost_usd`, `unpriced_*`, `cost_bases` and `price_age_hours`. `est_cost_usd` is `null` (never 0) for an unpriced model. `claudecli` reports no response model.
- **Failed-run accounting and first-turn context** — a `claudecli` run that fails, is cancelled or times out records the usage it spent (an `is_error` result's own usage/cost, the engine-discarded response of a fatal governance error, or the per-call usage seen on the stream, whose output tokens are mid-stream snapshots and so a lower bound; a run that reported nothing is a zero row with `cost_status: "unmeasured"`, `est_cost_usd: null`; a retried request sums every billed attempt). `usage_query` rows expose `task_status`, `usage_lower_bound`, `requested_model`, `cli_reported_cost_usd`, `cache_creation_1h_tokens`, and (turn grain) `first_turn` / `per_turn`; the task/result usage summaries carry `est_cost_usd`. See `entrypoint/agent-mcp/docs/logging.md`.
- **Delegation supervision** — enforces delegation depth, budget caps, and permission inheritance for child agents
- **Hook system** — pre/post interceptors for policy enforcement and observability

## Usage

This package is **published and importable** (`npm install @adhd/agent-engine-orchestrator`) — it is not truly `private`. Primary consumer is `@adhd/agent-mcp`, whose end users interact with it through the MCP server's tools (`task`, `result`, `agent_create`, etc.).

⚠️ **A direct (non-agent-mcp) consumer MUST wire provider credentials itself.** The engine ships `EngineConfig` as an **interface only** (`src/interfaces.ts`); there is no built-in `Environment`-backed default. In particular `createProvider(...)` resolves a credential via `EngineConfig.getProviderConfig(...)`; if you construct the engine without that wiring, every provider call fails with:

```
No credential for <provider>; set ADHD_AGENT_<PROVIDER>_SECRET
```

The `env: { secret: "ADHD_AGENT_..." }` pointers on agent definitions only resolve when the host supplies an `EngineConfig` whose `getProviderConfig` is backed by `@adhd/environment` (as `@adhd/agent-mcp` does in `entrypoint/agent-mcp/src/config.ts`'s `toEngineConfig()`). See `entrypoint/agent-mcp/test/unit/config.provider-credentials.spec.ts` for the negative control that asserts this failure mode with no env layers.

For engine integration:

```typescript
import { Orchestrator } from '@adhd/agent-engine-orchestrator';

// `run()` is an instance method taking the full dependency set; the
// constructor takes no dependencies. The host supplies an EngineConfig.
const orchestrator = new Orchestrator();

const result = await orchestrator.run({
  executionContext, // { taskId, sessionId, agentName, agentDefinition, recursionDepth, toolCallCount }
  messages,
  registry, // McpClientRegistry
  provider, // an LLMProvider (createProvider(agentDefinition.provider, ...))
  policy, // PolicyEngine
  taskStore,
  sessionStore,
  signal: new AbortController().signal,
  taskId: executionContext.taskId,
  config: engineConfig, // REQUIRED for provider credentials
});
```

## Key files

- `src/engine/orchestrator.ts` — main orchestration loop
- `src/providers/` — `anthropic`, `openai` (incl. OpenAI-compatible endpoints), and `claudecli` adapters
- `src/engine/policy.ts` — `PolicyEngine` (depth / tool-loop / delegation-allowlist enforcement)
- `src/plugins/` — hook system, config-file + default plugin loading

## `anthropic` provider: prompt-cache breakpoints and server tools

`providers/anthropic-cache.ts` places at most three 5-minute `cache_control` breakpoints (last tool, last
system block, last message block), each only when the estimated prefix reaches the model's minimum
cacheable size. The estimate is a lower bound. Server-executed tools (`web_search_*`, `web_fetch_*`)
are tiny `{type,name}` stubs on the wire but the API expands them into full definitions, so
`SERVER_TOOL_TOKEN_WEIGHTS` credits each its measured real weight (1090 tokens; measured on
`claude-haiku-4-5`: the pair adds >= 2190 tokens of turn-1 input). Without that credit an agent whose
real prefix was 6.1k tokens estimated at 2.4k and was never cached (`ebfe7421`). Prefixes with no server
tool are estimated as before. Operator view: `entrypoint/agent-mcp/docs/logging.md`.

### Cache guard calibration (`ebfe7421` CG)

The estimator is a `gpt-tokenizer` lower bound and stays short of the API after the server-tool credit. Three
real `claude-haiku-4-5` turns (shell_execute + `web_search_20250305` + `web_fetch_20250910`, OAuth two-block
system, 1/3/5 messages) were billed at `input_tokens` 3130 / 4404 / 4714 against estimates of 2532 / 3566 / 3770
(598 / 838 / 944 short; worst 20% of the real count: fixed per-request tool overhead, per-message framing, and
the tokenizer ratio on text). With the exact `estimate >= minimum` gate, turns 2 and 3 (both above Haiku 4.5's
4096 minimum) were never cached. The guard therefore places a breakpoint when the estimate reaches
`CACHE_GUARD_SAFETY_RATIO` (0.75) of the model minimum (`cacheGuardThreshold(model)`, 3072 for Haiku 4.5 and for an
unknown model). The per-model minimum table is unchanged and an unknown model still assumes 4096. A prefix far
below the minimum (about 1.5k tokens) and the real 3130-token turn 1 still place nothing.

Estimator tolerance (`ebfe7421` AC2): the real tools-block count is not separately measurable (the API reports one
`input_tokens` per request), so the tolerance is stated on the whole prefix, using the production estimator
`estimatePrefixTokens` (the function `applyCacheBreakpoints` gates on) against the three real requests:
`CACHE_ESTIMATE_LOWER_TOLERANCE * real <= estimate <= real` with the constant at 0.78. Measured ratios are 0.809 /
0.810 / 0.800 (2532/3130, 3566/4404, 3770/4714). The upper bound keeps the estimate a lower bound; the lower bound
(above the 0.75 gate ratio) means the gate clears every real prefix at or above the model minimum. The tools-block
component is `countTokens(JSON.stringify(tools)) + serverToolTokens(tools)`; on this fixture the server-tool credit
is 2180. Enforced by `test/unit/cacheguard-estimator-tolerance.spec.ts`.

Premium measurement (`ebfe7421` CG-AC3): a live run on `main` at `ca4851b5` against `claude-haiku-4-5` through the
anthropic provider (no tools; `cache_control` marks placed on the system and messages by the guard; real prefix
below the 4,096-token minimum) returned this usage per turn:

- turn 1: `input_tokens` 3571, `cache_creation_input_tokens` 0, `cache_read_input_tokens` 0, `output_tokens` 5,
  estimated cost 0.003596
- turn 2: `input_tokens` 3590, `cache_creation_input_tokens` 0, `cache_read_input_tokens` 0, `output_tokens` 5,
  estimated cost 0.003615

A `cache_control` prefix below the model minimum is billed as ordinary input, with no cache-write premium. This
is why the guard's margin is acceptable. Caveat: no same-prompt, no-breakpoint control exists, because the
provider's `promptCaching` option is not reachable from any agent or server setting. The conclusion rests on the
raw `cache_creation_input_tokens` of 0.

## `claudecli` provider: MCP tools run once, in the engine

`claude` is never handed your MCP servers. For each `chat()` that advertises tools, the provider starts a loopback Streamable-HTTP MCP bridge (127.0.0.1, random bearer token, Host-checked, closed when the call ends) and writes a `--mcp-config` that points only at it, one route per server so tool names stay `mcp__<server>__<tool>`. Every `tools/call` claude makes goes through the engine's `executeTool`, so each tool executes exactly once, under the engine registry client's `cwd`/`env`/srt and server/tool allowlist. Advertising MCP tools without an `executeTool` callback fails with `PROVIDER_ERROR`. Claude's own built-in tools are unchanged (`--tools` allowlist).

**Same-message concurrency (424b6362).** The CLI runs same-message MCP calls one at a time unless the tool advertises `readOnlyHint`. The bridge therefore advertises `{readOnlyHint:true}` for exactly the bare tool names `task`, `tasks_batch` and `agent` **on agent-mcp's own bridge route only** (server `agent-mcp`; `CONCURRENCY_HINT_TOOLS` / `AGENT_MCP_SERVER_NAME` in `src/providers/claudecli.ts`; a foreign server's tool that is also called `task` gets no hint, 95ee2a24 AC1) so parallel delegation actually runs in parallel. This is a CLI concurrency hint only: those tools create isolated child tasks and are not non-mutating, every call is still governed (a `deny` verdict still denies), and the hint is never present on agent-mcp's own external `tools/list`. Proof: `claudecli-concurrency-hint*.test.ts`, `claudecli-parallel-dispatch.e2e.test.ts`. The behavioural tests run on any claude version; one explicit tripwire test in `claudecli-concurrency-hint.e2e.test.ts` compares the installed version to the one the finding was recorded on (2.1.296) and fails with instructions when it drifts (95ee2a24 AC5).

## `claudecli` provider: a missing binary is not an auth error

If the `claude` child cannot start (not on `PATH` -> `spawn claude ENOENT`, or not executable), `chat()`
rejects with `PROVIDER_ERROR` whose message names the binary and the `PATH` searched, and carries
`data.spawnErrorCode`. `PROVIDER_AUTH_ERROR` ("returned empty result ... `claude auth status`") is reserved
for a CLI that started but returned nothing. Set the provider's `claudePath` to point at a non-PATH install.

## Provider faults and rate limits (`anthropic`, `claudecli`)

Both adapters classify every failure with the PF-1 classifier (`@adhd/agent-core-provider`
`classifyProviderError`) and throw a `ProviderCallError`: a `ToolError` whose `data` is the typed
`ProviderFailure` (`class`, `retryable`, `resumable`, `retryAfterMs`, `credentialScope`, `source`) and whose
`resetAt` is the ISO time a limit lifts. `providers/provider-failure.ts` is the single retry owner for these
two adapters:

- **Transient** (`rate_limited` 429, `overloaded` 529, `unavailable` 5xx): at most 2 retries (3 attempts),
  waiting `max(Retry-After, full-jitter backoff)` (`retryConfig` overrides the defaults 500ms / 8s / x2 for
  `anthropic`). Waiting is bounded by the provider `timeoutMs` (or `retryWindowMs`); an in-flight attempt is
  never aborted by it.
- **Quota, billing or usage-window limit** (a spend-limit 429, a `Retry-After` beyond 60s, a claudecli
  `rate_limit_event` with `status: "rejected"`): **zero retries**; the call fails fast with the reset time in
  the error message and `resetAt`.
- **Abort / timeout**: never retried; claudecli kills the whole process group.
- **After a tool ran** (claudecli built-ins or bridged MCP tools): never re-spawned.
- The SDK's own retries are off (`maxRetries: 0`), so there is exactly one retry loop.
- A claudecli `rate_limit_event` with `allowed_warning` is surfaced as `ProviderChatResponse.limitWarnings`
  (and logged), not swallowed.
- **Shared limiter, process-local.** A trip (a 429 wait, a quota/window limit) is remembered per credential
  (`trip:<providerType>:<credentialScope>[:<wireModel>]`) so every concurrent task **in the same process**
  pauses or fails fast instead of rediscovering it. It is not visible to other agent-mcp processes; the
  cross-process store is `provider_trips` in the provider-failure SPEC (PF-3), not built yet.

The engine's provider catch (`engine/orchestrator.ts`) still re-derives the task error code from text and
drops `ToolError.data`; see `test/unit/flt-engine-surface.spec.ts`.

### Compatibility with native `claude -p`

The native column is the CLI's **documented / observed-in-binary** behaviour, marked (doc), and was **not**
re-exercised here (no live traffic was sent to trigger a limit). The agent-mcp column is pinned by
`flt-anthropic-faults.test.ts`, `flt-claudecli-faults.test.ts` and `flt-claudecli-faults.e2e.test.ts`.

| Situation                      | Native `claude -p` (doc)                                                | agent-mcp `claudecli`                                                                           | agent-mcp `anthropic`                                           |
| ------------------------------ | ----------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- | --------------------------------------------------------------- |
| Binary missing                 | shell `command not found`, exit 127                                     | `PROVIDER_ERROR` naming the binary and PATH (b8372f5a)                                          | n/a                                                             |
| Not logged in / 401            | error result, non-zero exit                                             | exit 0 with no result: `PROVIDER_AUTH_ERROR` hint; any other evidence is reported as what it is | `PROVIDER_AUTH_ERROR`, never retried                            |
| Non-zero exit, no result       | non-zero exit, stderr text                                              | `PROVIDER_ERROR` with exit code and scrubbed stderr tail                                        | n/a                                                             |
| Transient 429                  | retries internally with backoff; result carries `api_error_status`      | classified `rate_limited` (retryable); <= 2 re-spawns with backoff                              | `PROVIDER_RATE_LIMITED`; <= 2 retries after `Retry-After`       |
| 529 overloaded                 | retries internally; surfaces the status                                 | `PROVIDER_OVERLOADED`, same bound                                                               | `PROVIDER_OVERLOADED`, same bound                               |
| Usage window / quota           | `rate_limit_event` `rejected` + error result naming the reset; no retry | `PROVIDER_RATE_LIMITED`, not retryable, reset time on the error; siblings fail fast             | billing 429 / `Retry-After` > 60s: no retry, reset on the error |
| Window warning                 | `rate_limit_event` `allowed_warning`                                    | `limitWarnings` on the response + log                                                           | n/a                                                             |
| Timeout                        | `API_TIMEOUT_MS`; no total cap in `-p`                                  | `PROVIDER_TIMEOUT` (engine signal); group killed                                                | `PROVIDER_TIMEOUT`; backoff bounded by `timeoutMs`              |
| Cancel                         | SIGINT stops the turn                                                   | abort kills the process group; no retry                                                         | abort rejects mid-backoff; no retry                             |
| Truncated stream (no `result`) | non-zero exit                                                           | exit status + stderr reported; never an auth error unless exit 0                                | SDK stream error classified (`unavailable`)                     |

## `claudecli` provider: isolation defaults

The `claudecli` adapter spawns `claude -p` as a worker, not as an interactive session. It always passes:

- `--strict-mcp-config` with `--mcp-config` set to the agent's own servers (an inline empty config when it declares none), so the child never loads the operator's MCP set (which includes agent-mcp itself).
- `--tools <allowedBuiltinTools>` (an allowlist; no tools -> `--tools ""`), so no newer built-in (Workflow, Skill, SendMessage, Cron*, Task*, ...) is available. Ignored in `systemPromptIsAgentSpec` mode, where the spec's `tools:` header governs.
- `--no-session-persistence` for a run with no engine session (and with `resumeSession: false` or `keepSessionTranscript`), so such tasks do not write transcripts into `~/.claude/projects`. Keep them for diagnosis with `keepSessionTranscript: true` on the provider config or `ADHD_AGENT_CLAUDECLI_KEEP_SESSION_TRANSCRIPT=1`.
- Session continuation: see "Session continuity" below. Where it cannot resume, continuation is a text replay (the CLI keeps no transcript), and the replay carries earlier turns' tool use: each run's tool calls and results are stored on its assistant message (`toolResults`, never `toolCalls`) and replayed as `Assistant called tool ...` / `Tool result (...)` lines before that turn's answer, so a fact that only appeared in a phase-1 tool result is recallable in phase 2. Stored inputs and outputs are bounded by the tool-result cap (`agent.toolResult.maxChars` / `ADHD_AGENT_TOOL_RESULT_MAX_CHARS`, `0` disables) and at most 100 tool uses per run. (54499db1)
- `CLAUDE_CODE_DISABLE_CLAUDE_MDS=1` and `CLAUDE_CODE_DISABLE_AUTO_MEMORY=1` in the child env (unless already set explicitly), so the operator's CLAUDE.md files and auto-memory are not injected into every task.
- `--setting-sources project` (non-spec mode), so the operator's user-level plugins, skills, agents and hooks are not listed into every task's first request (measured -953 input tokens per turn for a shell-only agent; 9ed453c1 CTX). Override with `settingSources` on the provider config (a comma list or array of `user|project|local`, or `"inherit"` for the CLI default) or `ADHD_AGENT_CLAUDECLI_SETTING_SOURCES`.

Tool results the CLI receives through the loopback bridge are bounded by the same head+tail cap as the API path (`ADHD_AGENT_TOOL_RESULT_MAX_CHARS`, default 6000), so one oversized `cat` is not re-sent on every later turn of the CLI's own loop.

### `claudecli` session continuity (b31e1fe5)

A task on an engine session keeps its CLI session, and the next task on the same engine session resumes it instead of replaying the history as text. Measured on claude-haiku-4-5 (a ~6k-token first task, then a second task on the same session):

| second task                                      | cache_creation 1h | first-turn cache_read | first-turn context | cache_read / context |
| ------------------------------------------------ | ----------------- | --------------------- | ------------------ | -------------------- |
| text replay, `--no-session-persistence` (before) | 6,312             | 0                     | 6,322              | 0.00                 |
| `--resume <id> --fork-session` (now)             | 121               | 6,288                 | 6,419              | 0.98                 |

Method and the alternative that was not built: the table is a real two-task session on claude-haiku-4-5 (a ~6k-token first prompt, one-word replies), read from the CLI result usage; `claudecli-phase2-cache.e2e.test.ts` re-measures it through the real provider on every e2e run (task 2: context 6,398, cache_read 6,251, 1h write 137, ratio 0.977). The other candidate, replaying history as structured prior turns over `--input-format stream-json`, was not built: `--resume` already leaves only the new tail uncached (121-137 tokens), so a byte-stable replayed prefix cannot improve on it, and a replay still re-writes any prefix whose bytes differ from what the first task cached.

How it behaves:

- The engine session id (`ExecutionContext.sessionId`, threaded by `createProvider`) is the key. The first task runs `--session-id <fresh uuid>`; later tasks run `--resume <latest> --fork-session` and send **only the messages the transcript does not cover**.
- Fork, never append: the parent transcript is only read, and every run writes its own new transcript, so concurrent tasks and concurrent agent-mcp processes never share a mutable file (ADR-0012).
- The registry fingerprints the exact role+text history each transcript covers. Compaction, windowing, edited history, or a changed system prompt, model, cwd or tool allowlist fall back to the original text replay (the key covers the system prompt, model, cwd, declared and gate-filtered built-in tools, the bridged MCP tools' names, descriptions and schemas, `--setting-sources`, and the permission mode; 95ee2a24 AC3); a resume the CLI cannot find ("No conversation found") is retried once as a text replay. Agent-spec mode, `keepSessionTranscript`, `resumeSession: false` on the provider config, and runs without an engine session keep the original `--no-session-persistence` behaviour.
- Retained state is per process. A transcript no live process can resume is garbage, so transcripts are deleted on `release()`, on LRU eviction (32 sessions; sessions never resumed are evicted before any session that has been resumed, so one-shot dispatches cannot push out a live conversation), after 1h idle (the cache TTL), at process exit, and on `SIGTERM`/`SIGINT` (the handler cleans up, then re-raises the signal unless the host has its own handler). Another process, or a restart, simply starts cold. A caller that knows an engine session can never get a second task passes `sessionResumable: false` to `createProvider` and that run keeps `--no-session-persistence` (nothing retained). (95ee2a24 AC4)
- A CLI session id comes from CLI output and becomes a file name, so only UUIDs are ever retained, resumed or deleted; anything else is ignored. (95ee2a24 AC2)
- Crash leak window. `SIGKILL`, an OOM kill, a crash or power loss cannot run any handler, so the transcripts that process still held stay on disk (`~/.claude/projects/*/<uuid>.jsonl`, 200 KB+ each, at most 32 sessions' worth per process). Each process records the ids it created in a ledger under `<claude config dir>/adhd-claudecli-ledgers/<pid>-<uuid>.json`; the next claudecli run in any process sweeps the ledgers of processes that are no longer alive (once per config dir per process), deleting exactly the recorded ids and nothing else (never other files in the projects dir, never a live process's ledger). So a crash leaks for at most the time until the next claudecli run; with no later run the files remain until you delete them. A recycled pid keeps its dead predecessor's ledger unswept until that pid exits.

The CLI executes its own built-in tools inside the one invocation, so the adapter only answers `tool_use` blocks for `mcp__`-prefixed tools the agent declared.

## Same-turn tool calls: bounded concurrency

When a model emits several tool calls in one turn, the engine runs them through a concurrency-limited pool (`p-queue`): reads and delegation tools overlap, while writes, edits and shell commands are ordered barriers (see [Same-turn ordering](#same-turn-ordering-r10-p1) below). `EngineConfig.toolCallConcurrency` is the in-flight limit; absent, non-integer or `< 1` means `DEFAULT_TOOL_CALL_CONCURRENCY` (8). Results are appended in call order regardless of completion order, `request_human_input` calls never enter the pool, and one failing call does not cancel its siblings (a fatal engine error such as `MAX_DEPTH_EXCEEDED` still aborts the turn and drops calls that have not started; calls already in flight are NOT aborted — they run to completion, so their post-hooks, usage accounting and side effects can fire after the turn has been rejected; pinned by `a4235310 AC4`). Each call works over its own locals, so the fan-out is safe under concurrent processes. The `task` tool's `background` default is unchanged. (35768ae8)

**One limiter, every provider.** The pool is a per-task limiter (`src/engine/tool-limiter.ts`, `createToolLimiter(config.toolCallConcurrency)`) shared by the native loop and the `claudecli` loopback bridge, so bridged `tools/call` requests are bounded by the same knob. The limiter is per task, so a bridged `task` call whose child needs a slot never deadlocks a parent at `toolCallConcurrency: 1`. The anthropic cache guard and the tool-result estimator count tokens through one bounded counter (`src/engine/bounded-token-count.ts`: exact up to 20,000 chars, sampled above), so no provider path can stall the event loop in the tokenizer.

### Same-turn ordering (R10 P1)

Concurrency inside a turn is not free-for-all. The engine gives every call of one assistant message a class and runs them under a deterministic rule that does not depend on timing or on the provider (it lives in the engine's dispatch loop, so `anthropic`, `openai` / DeepSeek and every other adapter that returns `toolCalls` get it unchanged):

- **`safe`** (reads): run in parallel with every other `safe` call, up to `toolCallConcurrency`, but never start before an EARLIER barrier has settled.
- **`barrier`** (writes, edits, shell): start only after every EARLIER call of the turn (except delegation tools) has settled, and every LATER call (except delegation tools) waits for it. "Settled" means finished or failed, so a failed barrier never strands a later call: each call of the turn still runs and still gets exactly one result, returned in call order.
- **`unordered`** (the agent-mcp delegation tools `agent`, `task`, `tasks_batch`, `result`, `task_cancel`, `task_resume`): never wait for and never hold up any other call, so `task` beside `make test` keeps overlapping.
- A fatal engine error (`MAX_DEPTH_EXCEEDED` and friends) still aborts the turn: calls that have not started never start.

Classification (`src/engine/tool-class.ts`, `classifyTool`; first match wins): `shell__shell_execute` is a barrier; the delegation tools are unordered; any other `agent-mcp__*` tool (session, usage, pricing, guide, task_list) is a barrier unless it advertises `readOnlyHint: true`; otherwise the server's MCP `annotations.readOnlyHint` decides (`true` safe, `false` barrier). **No annotation:** on the builtin `fs` and `shell` servers a barrier, on any other server `safe` (today's behaviour), so a third-party WRITE tool stays racy unless its server advertises `readOnlyHint: false`. Annotations flow from `tools/list` into `ToolDefinition.annotations` (`readOnlyHint`, `destructiveHint`, `idempotentHint` only) and are engine-internal: they are never serialized onto a provider request or into a tool hash. The pinned `@modelcontextprotocol/server-filesystem` annotates all of its tools; the registry logs a warning (it never fails start-up) if the `fs` server stops doing so.

**Cost, stated plainly.** Two shell commands emitted in one turn (for example `make test` and a lint run) used to overlap and now run one after the other: the turn costs the sum of their durations instead of the longer one. The unit test `tool-limiter-ordered.test.ts` ("documented tradeoff") measures it on a virtual clock: 2000 ms and 1500 ms commands take 2000 ms unordered and 3500 ms ordered. Reads still overlap. A model that wants two independent long commands to overlap uses one command that does it (for example `make -j2 test lint`) or a `tasks_batch`; the shell tool guidance (`shellGuidance()`) tells it so.

### Concurrent MCP connect (R10 P10)

`McpClientRegistry.listAllTools` connects the configured servers concurrently, at most `DEFAULT_MCP_CONNECT_CONCURRENCY` (4) at a time, clamped to `MAX_MCP_CONNECT_CONCURRENCY` (8) (constructor option `connectConcurrency`). The tool list, the routing table and the failure warnings are assembled in configured server order after all outcomes are in, so they are identical to a serial walk; a server that fails is isolated and degrades exactly as before. `registry.startupTimings()` returns `{ connectMs, toolsReadyMs }` (per-server connect-and-list time, total time to a ready tool list) and `registry.toolClass(server, tool)` the class above. The engine emits the `task:startup` hook once per task with `mcpConnectMs`, `toolsReadyMs` and `toolCount`; `queueWaitMs` and `sessionMs` happen before `Orchestrator.run`, so only the dispatching tool can measure them: `tools/task.ts` times enqueue-to-dequeue in the three run closures (sync, background, DAG redispatch) and every session-store call, and passes them as the optional `OrchestratorRunInput.startupStamps` (`OrchestratorStartupStamps`), which `task:startup` forwards verbatim. A dispatch with a parent (a delegated `task` call, or a redispatched row that records a `parentTaskId`) is stamped; a direct call with no parent, or a direct `Orchestrator.run`, leaves both absent, never `0`.

### Per-call trace signals

`pre:tool_call` carries `concurrencyClass`, `turnIndex`, `groupIndex` and `queuedMs`; `post:tool_call` carries `errorClass` and `resultBytes`. `concurrencyClass`, `turnIndex` and the planned `groupIndex` are set when the event fires (the event fires during governance, before dispatch); `queuedMs` and the final `groupIndex` only exist once the call starts, so the engine completes them on the SAME payload object (a handler that keeps the payload reads them at `post:tool_call`; they are absent for a call that never started). `resultBytes` is the UTF-8 size of the text the model is shown, after the size cap and before `transform:tool_result` and the wire encoding. `noteAppended` is not set by the engine. The claudecli bridge path sets none of these fields (the CLI runs its own tool loop).

**Task events.** Besides `MODEL_REQUEST`, `MODEL_RESPONSE`, `TOOL_CALL`, `TOOL_RESULT`, `TOOL_ARG_COERCED` and the terminal events, two typed events are persisted to `task_events` (`src/engine/task-event-hooks.ts`): `budget:unpriced_model` (the budget plugin could not price a model for the `cost` cap) and `provider:builtin_bypass` (a `claudecli` agent enabled CLI built-ins, which run inside the `claude` process and skip hooks including the EOL hook, argument coercion, the result cap, the token estimator and this pool; built-ins are default-deny and the warning is silent unless an agent opts in, and is emitted once per task and live built-in set, not once per model turn; `registerTaskEventHooks` is idempotent per hook registry, and agent-spec mode also discloses a block-style `tools:` list). The orchestrator also appends two events directly: `provider:history_degraded` (payload `{ reason, echoedMessages, healed }`: the API rejected the replayed provider echo, the provider retried once without it, the engine stopped echoing for the run and deleted the session's stored echo, so `healed` is always `true`; `reason` is `api_rejected_replay` followed by the block-type keywords the rejection named, never the API text; `echoedMessages` is how many assistant messages were replayed with echoed blocks) and `provider:pause_continued` (payload `{ n }`, the 1-based continuation number, one per provider-driven `pause_turn` continuation, each vetted by `pre:model_request` enforcement). Both are described under [Provider echo](#provider-echo-anthropic). Which behaviors apply to which provider, including the built-in CRLF caveat and `reasoningTokens` itemisation limits: [docs/agent/provider-parity.md](../../../docs/agent/provider-parity.md).

**Completion warnings (cbd559eb).** A task whose final stop is `completed`, whose agent had at least one tool granted, and whose task-wide `toolUseCount` is zero completes with `warnings: ["no_tool_use"]`. The status and `result` are unchanged. The warning is written to the `TASK_COMPLETED` payload (omitted when empty), passed on the `task:completed` hook payload and the `done` stream event, forwarded in the agent-mcp `notifications/task/completed` notification, and returned by the synchronous `task` result. The engine also logs one `warn` line per flagged task. `toolUseCount` counts every requested tool call, including denied ones, plus the CLI-internal tool uses a `claudecli` provider reports.

## `claudecli` provider: governance (permission gate, caps, hooks)

The `claude` CLI runs its own tool loop, so its tool calls bypass the engine's dispatch loop. They are governed anyway (f9dadeaa):

- **Bridged MCP tools** (every tool of the agent's `mcpServers`) pass through the same per-call guard as an API-path call, before the allowlist check and before the server is called: `permissionGate` (`deny` -> `PERMISSION_DENIED` result, never executed), `pre:tool_call`, `policy.check` + `toolCallCount++` (so `maxToolLoops`, recursion depth and delegation allowlists bound them), then `post:tool_call` and `transform:tool_result`. A cap/budget/delegation violation is returned to the CLI as an `isError` result `[MAX_TOOL_LOOPS_EXCEEDED] ...` and the task then fails with that same error, exactly like the native path.
- **`ask` fails closed on the bridge.** A permission `ask` cannot be answered inside the CLI's loop (no HITL suspend or parent escalation over the bridge), so the call is refused with `PERMISSION_ASK_DENIED` ("HITL suspend is not supported over the claudecli tool bridge"). Use `allow` or `deny` for tools a claudecli agent may reach.
- **CLI built-ins** (`Bash`, `Read`, `Edit`, `Write`, ...) are gated as server `claude-builtin` (rule `claude-builtin.Bash`, or `claude-builtin.*`; a bare `*` rule matches too). A built-in whose verdict is `deny` or `ask` is removed from the `--tools` allowlist, so it does not exist for the child. In `systemPromptIsAgentSpec` mode the spec's `tools:` header, not the engine, chooses built-ins, so a gate that denies/asks any built-in makes the provider **refuse to spawn** (`PROVIDER_ERROR ... refuses to spawn in agent-spec mode`) instead of ignoring the gate.
- **`--dangerously-skip-permissions` is kept**, because headless `-p` has nobody to answer a CLI permission prompt. What it leaves reachable is exactly: the `--tools` allowlist above, the single loopback bridge (`--strict-mcp-config`), and nothing else. The CLI's own permission mode is not a control the engine relies on.

## Architecture

- Part of the 6-package agent framework family
- Depends on: `@adhd/agent-base-types`, `@adhd/agent-store-runtime`
- Depended on by: `@adhd/agent-mcp`

See `/entrypoint/agent-mcp/docs/architecture-and-security.md` for the full agent runtime architecture.

## Tool-result token estimate

`tool_call_est_result_tokens` on `TOOL_RESULT` events is exact for results of at most 20,000 chars and a head+tail-sample estimate above that (`tool_call_est_result_tokens_estimated: true`), so a huge single-character run cannot stall the event loop in the tokenizer (d89e20f4). See `src/engine/tool-result-tokens.ts` and `entrypoint/agent-mcp/docs/logging.md`.

The stored `TOOL_RESULT.result` is the model-visible text clipped to 16,000 chars (`TOOL_RESULT_EVENT_MAX_CHARS`, `clipForStorage`); `result_sha256` hashes the full model-visible text, and a clipped result adds `result_stored_clipped` and `result_model_visible_chars`. With the model cap at `0` the event keeps the head+tail of the full text, not all of it.

## Tool results on the provider wire

A stored tool result is whatever the tool returned; for an MCP tool that is the content array `[{ "type": "text", "text": "..." }]`. Every adapter sends the model that text, never a JSON string of the array (R10 S1; the old form escaped file text inside a JSON document, hid CR LF as two characters and cost tokens on every read):

| Stored result                   | `anthropic` `tool_result.content`                                                                                                                                     | `openai` (incl. DeepSeek) `role:"tool"` `content`                                                                                                                         |
| ------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| MCP array of text blocks        | one string: non-empty block texts joined by `\n`, characters verbatim                                                                                                 | the same string (a plain string is required; DeepSeek rejects a content-part array)                                                                                       |
| MCP array with a non-text block | array of Anthropic blocks: text as text, `image/jpeg\|png\|gif\|webp` as a base64 image block, every other block as a text block holding its JSON; empty text dropped | one string: text blocks as raw text, every other block as its JSON, one per line in order (the array is never JSON-encoded into a string, so no `[{"type":"text"` prefix) |
| string                          | the string                                                                                                                                                            | the string                                                                                                                                                                |
| anything else                   | its JSON, once                                                                                                                                                        | its JSON, once                                                                                                                                                            |

`is_error` is preserved. The size cap (`agent.toolResult.maxChars`, default 6000) measures and slices the text the model reads for an all-text MCP array, so an over-cap read is a head and a tail of real source lines with the usual notice, and escaping alone never trips the cap. Results with a non-text block and engine objects are capped as their JSON, as before. The stored result, compaction and telemetry are unchanged; a session resumed across this change pays one prompt-cache rewrite. `ToolDefinition.annotations` is engine-internal and is never serialized onto the wire.

An `anthropic` provider config may set `thinking` (`{ "type": "adaptive", "display"?: "summarized" | "omitted" }` or `{ "type": "disabled" }`); it is sent verbatim as the request's `thinking` field. Unset (the default) sends no `thinking` field, so the request is byte-identical to one built before the option existed. Whether a given model accepts a `thinking` type or `temperature` alongside it is the API's call, not validated here.

## Provider echo (`anthropic`)

The Anthropic API wants the assistant turns of a history back as it produced them: thinking blocks with their signatures, `server_tool_use` blocks and the `web_fetch_tool_result` / `web_search_tool_result` blocks that answer them. The `anthropic` provider captures those blocks verbatim as an `IProviderEcho` (a side record keyed by assistant message id, never a field of `Message`). The engine replays it on every request of the run and stores it in the `message_provider_echo` table (agent-mcp migration 0017, see [agent-store-runtime](../agent-store-runtime/README.md)), so a later task in the same session replays it too. Other providers produce no echo and are unaffected; a request without echoes is byte-identical to one built before this existed.

**What is stored.** One row per assistant message, split into two tiers by `partitionEcho` (`src/providers/anthropic-echo.ts`):

| Tier | Blocks                                                                                                                                                                                                                                                                  | Stored                                                                                                                                                                                                                                                                                                                                                                                | Expires                                                                   |
| ---- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| T    | `thinking`, `redacted_thinking`, `text`, client `tool_use`                                                                                                                                                                                                              | Up to `echo.maxMessageBytes` per message. If tier T alone is larger, nothing is stored for that message and it replays from the legacy rebuild.                                                                                                                                                                                                                                       | Never                                                                     |
| S    | `server_tool_use` and every provider `*_tool_result` block (third-party page and search content); `partitionEcho` also counts `mcp_tool_use` as tier S for the persistence caps, but the store's expiry strip removes only `server_tool_use` and `*_tool_result` blocks | Only while `echo.serverResultTtlMinutes` is above 0, the `transform:server_result_persist` hook is not vetoed, the message fits `echo.maxMessageBytes` (the largest tool pairs are dropped first, always whole pairs), and the session's stored tier S bytes plus this message's stay within `echo.maxSessionBytes` (otherwise this message keeps no tier S; tier T is still stored). | After the session has been idle longer than `echo.serverResultTtlMinutes` |

The live run replays its own full echo and is never capped or expired mid-run; the caps decide only what later tasks can replay. The limits reach the engine as `EngineConfig.echo` (`EchoCaps`: `maxMessageBytes`, `maxSessionBytes`, `serverResultTtlMs`). When `EngineConfig.echo` is absent nothing is stored or loaded across tasks (in-run replay still happens). agent-mcp fills it from the Environment cascade (defaults 131072 bytes, 4194304 bytes, 10 minutes), listed in the [agent-mcp README](../../../entrypoint/agent-mcp/README.md#common-environment-variables); `echo.serverResultTtlMinutes: 0` never stores tier S.

**TTL is session idle time.** `loadSessionEchoes` (`src/tools/task.ts`) measures the gap between now and the newest message of the history loaded before the new prompt is appended. When that gap is strictly longer than the TTL, every tier S block of the whole session is stripped from replay (all or nothing per session; tier T is kept), and `SessionStore.sweepEchoes` reclaims the stored bodies on a throttled sweep outside the model-call path.

**Degrade once, then self-heal.** If the API rejects the replayed history (an `invalid_request` naming an echoed block type), the provider retries exactly once with the legacy rebuild and reports `echoDegraded`. Only a rejection of the first request of a call qualifies. The engine then appends `provider:history_degraded`, deletes the session's stored echo and stops echoing for the rest of the run, so later tasks do not re-send the rejected blocks. A context-length rejection is not an echo rejection: it is not retried, the echo is not degraded and its rows are kept, and the task fails with the same provider error it gets without echo, `PROVIDER_ERROR` (an Anthropic "prompt is too long" 400 classifies as `unknown`; pinned by `test/unit/anthropic-echo-session.spec.ts` and `agent-core-provider/src/__tests__/failure/classify.fixtures.test.ts`).

**`pause_turn` continuation.** When the API pauses a long server-tool turn, the provider re-sends the request with the paused content appended (`src/providers/anthropic-pause.ts`). Every continuation is a real model call and is counted in `reportedModelCalls`. Before each one the engine runs the abort check and `pre:model_request` enforcement (budget and cost caps; enforce only, so tracing spans and turn counters stay one per turn) and appends `provider:pause_continued {n}`. The turn is allowed at most 5 requests: the 5th consecutive pause fails the task with `PROVIDER_ERROR` ("provider paused the turn 5 times without finishing") instead of completing on partial content, and a paused turn that holds a client `tool_use` also fails with `PROVIDER_ERROR`. The spend of the calls already made is recorded on the failed `MODEL_RESPONSE`.

**Veto hook.** `transform:server_result_persist` (`{ sessionId, agentName?, serverBytes, persist }`) is emitted once per assistant message that has tier S bytes to store, before they are stored. The veto is sticky: once any handler sets `persist = false`, a later handler cannot set it back, and a registry whose `emit` throws fails closed (nothing from tier S is stored). A vetoed message still replays its server results within the run. The sanitize plugin vetoes with `delegationOnly: false` ([README](../agent-plugin-sanitize/README.md)).

**Privacy.** Signatures, encrypted content and fetched page text are stored in `message_provider_echo` and nowhere else in the database or the engine's own output: not in `messages`, `task_events`, hook payloads, engine logs or error messages (asserted by `anthropic-echo-session.test.ts`). `provider:history_degraded.reason` carries block-type keywords only. `session_clear` deletes a session's echo rows. The agent-mcp raw wire log (`logging.api`, on by default) records provider request and response bodies, which contain these blocks; set `logging.api` to `off` where that is not acceptable ([logging.md](../../../entrypoint/agent-mcp/docs/logging.md)).

**Failure isolation.** A failure to load, append, sweep or delete echo never fails a task. It logs one WARN per process (the operation and the error class only, no content) and the run continues on legacy history.

**Observability.** The `MODEL_RESPONSE` payload gains `echoBlocks` and `echoBytes` (what the response captured) and `echoReplayedMessages` and `echoReplayedBytes` (what the request replayed). They are counts only and are absent when nothing was captured or replayed. `usage_query` task grain counts every continuation of a paused turn in `model_calls`; the turn grain reports `1` per turn (`src/tools/usage.ts`).

## Live tests (env-gated, paid third-party model)

| Test file                             | Gate                                                | Calls                                                                                                                                                              | Owner                |
| ------------------------------------- | --------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------- |
| `test/e2e/anthropic-echo-live.e2e.ts` | `ADHD_AGENT_LIVE_ECHO=1` (plus `ANTHROPIC_API_KEY`) | a real paid model, Anthropic `claude-haiku-5-5` at effort `high`; at most 6 requests per run (hard counter), `max_tokens` 4096, no retries; typical run 4 requests | **nix (repo owner)** |

- **Why it is gated.** It calls a real paid model, the only gate reason the repo allows (root `AGENTS.md` section 7, "Live testing is mandatory"). Nothing else about it is gated: its offline half (request-cap, body-inspection and redaction controls, plus a full run of the same rig against the offline contract fake, and a check that this section, `AGENTS.md` and the file header all name the gate and the owner) runs ungated in the project's `e2e` target (CI `nx affected -t e2e`; ADR 0009, backlog f3683008), not in the pre-push `test` lane.
- **Off by default and off in CI.** Unset, every live test is reported `SKIPPED` with a reason naming the gate and the owner, and the file makes no network call. Setting the gate without `ANTHROPIC_API_KEY` turns the suite red; there is no silent skip once enabled.
- **What it proves** (R9-hist S7, spec-v2 AC13): the live API accepts the assistant history this package replays: (a) a real thinking turn with its signature byte for byte, (b) a real `server_tool_use` + `web_fetch_tool_result` pair including its `citations` / `caller` / `citations: null` shapes, (c) an empty `text` block dropped before the request, (d) a real `pause_turn` continuation when the model produces one (otherwise reported "not exercised", never faked), (e) the post-TTL shape with tier S stripped and tier T kept, and (f), informational and last, whether a dangling `server_tool_use` tail is accepted (this gates S3b).
- **Diagnostics and prerequisites.** Turn 1 writes one `turn 1 diagnostics:` line to the run summary before checking anything: HTTP statuses, stop reason, block types and counts, output tokens, elapsed ms, whether the sent request carried a `thinking` field, its `output_config.effort`, and the web_fetch pair status (types, counts and booleans only). The executed `web_fetch` pair is the only hard prerequisite of (b)(c)(e)(f). A turn without a thinking block fails only item (a), reported as "NOT EXERCISED"; the provider sends `output_config.effort` and, unless the provider config sets `thinking`, no `thinking` field, so whether thinking blocks appear is the model's choice at that effort.
- **Privacy.** Assertions compare hashes, counts and block types only. The run prints no signature, page text, request body or key.
- **How to run** (owner only, from the repo root; bypass nx, whose cache key is blind to the env var and can replay a cached SKIPPED):

  ```bash
  ADHD_AGENT_LIVE_ECHO=1 ANTHROPIC_API_KEY=<key> npx vitest run \
    --config packages/agent/agent-engine-orchestrator/vitest.e2e.config.ts anthropic-echo-live
  ```

The Claude CLI concurrency, parallel dispatch, and prompt cache probes use a real paid provider and require authorization from **nix (repo owner)**. The normal CI lane runs the offline bridge and subprocess tests. To run the paid probes, use an authenticated Claude CLI and invoke Vitest directly:

```bash
ADHD_CLAUDECLI_LIVE=1 npx vitest run \
  --config packages/agent/agent-engine-orchestrator/vitest.live.config.ts
```
