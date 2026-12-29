# Spec: routing (af826533) and resume (b629c8c6, plus 6afff610 AC5 and the f4ceea85 ask)

Main @ 13e35aa6. GitNexus was down, so everything was read directly with rg and targeted reads. ADRs read: 0001, 0002, 0004, 0008, 0009 and 0016.

Old uids redirect to these current ones:

| Old | Current |
|---|---|
| ffa8ba97 | 3b715df2 |
| a99c7a5e | 91f591cf |
| c5db57f8 | 17eee8c6 |
| 8a7812d8 | be1e6ef3 |
| f92e7306 | e04a69e8 |
| b3295655 | 7da11874 |
| 6b23929b | f4ceea85 |

## Summary

**Routing.** Three pure pieces in dispatch-base-spec:
- a lane filter;
- `deriveToolGrant` (agent definition → lane vocabulary), which does not exist today;
- a `routing` field on the milestone.

On top of those, a typed agent-control port beside `IDispatchAgentRunner`, and session handlers in dispatch-cli. The pick, the derived `tool_grant` and the rationale land through one `update()` mutator.

**Resume.** Resume is bounded by one fact found in code: a suspension exists only inside the agent-mcp process that parked it.
- The resolver is an in-process `Map` (`agent-engine-orchestrator/src/engine/orchestrator.ts:412-420`).
- `task_resume` sent to any other process permanently marks the task `failed` with `TASK_NOT_RESUMABLE` (`tools/task.ts:1258-1267`).

So `answer` goes only through the session's own live runner. Every suspension records its holder, and `inbox` labels each one `live`, `held-elsewhere` or `orphaned`.

## Findings that change interfaces

These are the evidence behind the design.

**F1 – The printed resume command is destructive outside the parking process.**
- Who prints or promises it today:
  - `status` tells the user to call `task_resume` (`dispatch-cli/src/api.ts:104-120`, `core.ts:570-577`);
  - 6afff610 AC5 promises "its exact resume command".
- Why it breaks:
  - A one-shot `run --no-dry-run` exits and its stdio child dies with it.
  - A later `task_resume` from any other agent-mcp process fails the task.
  - `reconnect` (cd33eab3) and `session --open` orphan every open suspension in the same way.
- **Bug, unfiled.**

**F2 – The HITL question text is not reachable over MCP.**
- Where it actually lives: the `prompt` argument is persisted only inside the assistant session message (`orchestrator.ts:2051`).
- What does not carry it:
  - the awaiting_input status write, which holds only `resumeToken` (`:853`, `:1046`);
  - the TOOL_CALL event, which carries `{tool, callId, resumeToken}` and is appended after the resume (`:2340-2344`);
  - `hitl:suspend`, which is a hook emit only (`:2309`).
- No MCP tool reads session messages (the tool list is in `server.ts`).
- Per ADR-0002 the fix belongs at the source, in agent-engine-orchestrator. This widens b629c8c6 beyond its declared `session/**` scope.

**F3 – The agent-to-lane mapping is missing.**
- Lanes use Claude-Code tool names (`lanes.ts:17-25`).
- `AgentDefinition` carries `mcpServers`, `nativeTooling{fs,shell,dispatch}`, `nativeWebTools` and an optional `provider` (`agent-base-types/src/domain.ts:575-631`). It has no tools list.
- af826533's claim that a candidate "carries its tools" is false.
- `validateLaneGrant` fails with `lane_tool_grant_missing` (`validate.ts:200-203`) when a lane milestone has no `tool_grant`. Routing must therefore write `tool_grant` together with `agent`.

**F4 – No task id on log entries.**
- `DispatchLogEntry` has no task id (`types.ts:445-477`). Only `suspension.taskId` exists.
- So `events <slug>` cannot find "the milestone's latest task".

**F5 – `run` never validates.**
- `runCycleCore` never calls `validateDagJson` (`core.ts:654-699`).
- A milestone with operations and `agent: null` compiles to `agent_name: ''` (`optimize.ts:140-144,440`).
- That breaks af826533 AC4's requirement that `run` refuses the plan.

**F6 – HITL needs sessioned units.**
- `fire()` sets `background: true` only when `session_id` is set (`agent-runner.ts:584-603`).
- An unsessioned, synchronous task is refused with "no reachable approver" (`orchestrator.ts:2210-2215`).
- No item owns stamping `session_id` in the session. See H3.

**F7 – Duplicated suspension lookup.** Two near-duplicate functions find a milestone's latest suspension:
- `core.ts:129-144` (`latestSuspensionForMilestone`);
- `orchestrator.ts:1635-1653` (`latestEntryByMilestone`).

`inbox` would make a third.

**F8 – The shared fake-model fixture is missing two capabilities.** b6b1f7d8 AC3 promises scripted usage, a latch and a seeded model id. It does not promise:
- request-body capture plus a request count (needed by routing AC2, AC4 and AC8);
- a scripted multi-turn queue that includes a `tool_use` of `builtin__request_human_input` (needed by b629c8c6 AC4).

b6b1f7d8 AC4 still says "disables the price pull", which is stale against 17eee8c6 (now a typed URL pointed at the fake).

## Files

| Path | Change | Read tok | Out tok |
|---|---|---|---|
| packages/dispatch/dispatch-base-spec/src/lib/types.ts (516-538, 445-477) | modify | 600 | 350 |
| packages/dispatch/dispatch-base-spec/src/lib/lanes.ts | modify | 500 | 700 |
| packages/dispatch/dispatch-base-spec/src/lib/validate.ts (170-215) | modify | 700 | 300 |
| packages/dispatch/dispatch-base-spec/src/dag-v5.schema.json (milestone, dispatchLogEntry) | modify | 400 | 200 |
| packages/dispatch/dispatch-orchestrator/src/lib/agent-runner.ts (129-187, 444-666) | modify | 2500 | 1200 |
| packages/dispatch/dispatch-orchestrator/src/test/helpers/mock-agent-runner.ts | modify | 800 | 500 |
| packages/dispatch/dispatch-orchestrator/src/lib/orchestrator.ts (1395-1470, 1595-1615, 1625-1760) | modify | 2200 | 550 |
| packages/dispatch/dispatch-orchestrator/src/index.ts | modify | 200 | 60 |
| packages/agent/agent-engine-orchestrator/src/engine/orchestrator.ts (~853, ~1046, ~2262-2290) | modify | 1500 | 250 |
| packages/agent/agent-engine-orchestrator/src/validation/task.ts:48 (event-type list) | modify | 200 | 30 |
| entrypoint/dispatch-cli/src/lib/session/route.ts | create | 0 | 1400 |
| entrypoint/dispatch-cli/src/lib/session/router-prompt.ts | create | 0 | 400 |
| entrypoint/dispatch-cli/src/lib/session/hitl.ts (inbox/answer/events) | create | 0 | 1200 |
| entrypoint/dispatch-cli/src/lib/session/preflight.ts | create | 0 | 300 |
| entrypoint/dispatch-cli/src/lib/core.ts (129-144, 563-612) | modify | 900 | 200 |
| entrypoint/dispatch-cli/src/api.ts:104-120 | modify | 200 | 80 |

The session directory `entrypoint/dispatch-cli/src/lib/session/` is created by 6afff610; these files land inside it.

## Interface changes

### dispatch-base-spec/src/lib/types.ts — `MilestoneDag` (516-538)

```ts
// BEFORE: lane?: string; tool_grant?: string[];
// AFTER (additive)
export interface MilestoneRouting {
  source: 'auto' | 'manual' | 'sole-candidate';
  agent: string;
  rationale: string | null;        // null for manual
  router: string | null;           // selector agent name; null unless source==='auto'
  prompt_version: string | null;   // e.g. 'router-v1'; 'unknown' for a --router custom agent
  routed_at: string;               // ISO
}
export interface MilestoneDag { /* …existing… */ routing?: MilestoneRouting | null; }
```

### types.ts — `DispatchLogEntry` (445-477)

```ts
// BEFORE: suspension?: { taskId: string; resumeToken: string } | null;
// AFTER (all new keys optional; old dag.json still reads)
task_id?: string | null;   // agent-mcp task fired for this entry (F4)
suspension?: {
  taskId: string; resumeToken: string;
  kind?: 'agent-task' | 'fs-op';   // absent ⇒ 'agent-task'; 'fs-op' is owned by f4ceea85
  holder?: { pid: number; instance: string } | null; // dispatch process pid + runner instanceId
} | null;
```

### lanes.ts — new pure exports

```ts
export type AgentToolSource = Pick<AgentDefinition,'name'|'description'|'mcpServers'|'nativeTooling'|'nativeWebTools'|'provider'>;
/** Lane-vocabulary grant. nativeTooling.fs truthy → Read,Write,Edit; shell truthy → Bash;
 *  nativeWebTools!==false && provider?.type==='anthropic' → WebSearch,WebFetch;
 *  each mcpServers key k → `mcp__${k}__*`. Sorted, deduped. */
export function deriveToolGrant(def: AgentToolSource): string[];
export interface RoutingCandidates {
  eligible: { name: string; description: string | null; grant: string[] }[];
  rejected: { name: string; missing: string[][] }[];
  unfiltered: boolean;            // milestone has no lane
}
export function routingCandidates(m: Pick<MilestoneDag,'lane'>, agents: AgentToolSource[], exclude?: string[]): RoutingCandidates;
```

dispatch-base-spec already depends on `@adhd/agent-base-types` (its package.json), so this adds no new edge.

### validate.ts

- Add `validateRouting(slug, m, errors)`, with code `invalid_routing`. It checks shape only; when routing is non-null, `routing.agent` must equal `m.agent`.
- The schema JSON adds the `routing` and `task_id` properties and `suspension` (the schema already omits `suspension`). The milestone `additionalProperties` stays open (verified).

### agent-runner.ts — new sibling port (`IDispatchAgentRunner` unchanged)

```ts
export interface AgentSummaryWire { name: string; description?: string; mcpServers: Record<string,unknown>;
  nativeTooling?: Record<string,unknown>; nativeWebTools?: boolean; provider?: { type: string; model?: string } }
export interface TaskEventsPage { events: Array<{ type: string; payload: unknown; created_at: string }>; total: number; has_more: boolean }
export interface IAgentControlPort {
  readonly instanceId: string;                              // uuid per runner (fresh on reconnect)
  listAgents(): Promise<AgentSummaryWire[]>;                // agent_list
  readAgent(name: string): Promise<AgentSummaryWire | null>; // agent_read; AGENT_NOT_FOUND → null
  createAgent(input: Record<string, unknown>): Promise<void>; // agent_create
  prompt(agent: string, text: string): Promise<{ taskId: string; status: DispatchTaskStatus; text: string | null }>;
      // unsessioned `task` is synchronous (background is ignored, agent-runner.ts:597-602), bounded by the
      // runner's requestTimeoutMs; then a `result` read for Task.result. It never suspends: the selector has hitl:false
  resume(taskId: string, resumeToken: string, answer: string): Promise<void>;  // task_resume
  awaitTask(taskId: string, waitMs: number): Promise<Awaited<ReturnType<IDispatchAgentRunner['poll']>>>; // result{wait_ms}
  events(taskId: string, page: { limit?: number; offset?: number }): Promise<TaskEventsPage>; // task_events
  holds(taskId: string): boolean;                           // fired by THIS instance
}
export class AgentMcpRunner implements IDispatchAgentRunner, IAgentControlPort { … }
```

`MockAgentRunner` implements `IAgentControlPort` deterministically:
- `listAgents` returns a seeded list;
- `prompt` returns scripted text;
- `holds` reads its own fired set.

`IDispatchAgentRunner` stays unchanged, so every existing fake keeps compiling.

### Orchestrator holder stamping

There is no new deps field. When the runner also implements `IAgentControlPort` (checked with an `'instanceId' in runner` guard), the orchestrator stamps `holder = {pid: process.pid, instance: runner.instanceId}` on every parked suspension. Otherwise it stamps `holder: null`.

- `OrchestratorDeps` and the `runCycleCore` signature (`core.ts:654-699`) are unchanged.
- `reconcileSuspendedUnits` (`orchestrator.ts:1676`) also stamps `task_id = suspension.taskId` on the entries it appends, so a slug's latest entry always carries a task id.

### agent-engine-orchestrator: a new `HITL_SUSPENDED` task event

It is appended before every awaiting_input status write, with this payload:

```ts
{ kind: 'request_human_input' | 'permission_ask' | 'escalation', question: string | null, tool: string | null, resumeToken: string | null }
```

- `request_human_input`: `question` = `tc.arguments.prompt`.
- Permission ask: `tool` = the qualified tool name.
- The type is registered at `validation/task.ts:48` and read through the existing `task_events`.
- This is additive. ADR-0004 is unaffected, because the event list is a flat payload.

## Behavioral contract: routing (af826533)

The dispatch-cli session commands:

**`route --auto [--router <name>] [--live --yes]`**
1. Requires a connected runner (6afff610 `connect`); otherwise it exits non-zero with "connect first".
2. `agents = listAgents()`. This is a registry read and makes no model call, so it is allowed in dry mode. This is how AC8 is read.
3. The selector name (default `dispatch-router`) is excluded from the candidates.
4. For every milestone with `agent === null`, it computes `routingCandidates`.
5. **Router check, once.** Under `--live`, if any milestone has two or more candidates, `readAgent(router)` runs once, before any `update()`. If it returns null, the command exits non-zero, prints `dispatch-cli router init --provider <p> --model <m>`, and writes nothing at all, not even sole-candidate picks (AC7).
6. **Dry** (no `--live --yes`):
   - prints `slug -> <first eligible> (unscored)`, or `slug -> none: missing [<groups>]`;
   - makes no model request and no dag.json write (AC8).
7. **Live:**
   - **Zero candidates:** no call; unassigned; prints the missing groups (AC4).
   - **One candidate:** no call; `source: 'sole-candidate'`, `rationale: 'only candidate after lane filter'`.
   - **Two or more candidates:**
     - It calls `prompt(router, buildSelectorRequest(...))`. The request is JSON-in-text: the milestone's slug, description, phase and lane, plus each eligible candidate's `{name, description, grant}` only (AC2).
     - The reply must parse as JSON `{agent: string, rationale: string}`.
     - If `agent` is outside the eligible set, or the reply is unparseable, the milestone is refused: unassigned, and it prints `refused <slug>: <name|unparseable>` (AC3).
   - A candidate with no description is still offered, with a warning naming it.
8. **Write.** Each accepted pick is one `update()` mutator: `applyDagEdit({kind:'route', slug, agent, tool_grant: deriveToolGrant(def), routing})`.
   - The mutator re-checks `agent === null` and that the milestone is not pending or dispatched in a live run. If either check fails, it is skipped with the message "changed concurrently". A concurrent manual route always wins (AC5).
   - Selector calls run outside `update()`. They never run inside the mutator.
9. Output: one line per milestone, `slug -> agent: <rationale>` (AC1). `dispatch_log` is untouched (AC6).

**`route <slug> <agent>`** (manual)
- Refuses an agent that is not in `listAgents()`.
- Sets `agent`, `tool_grant` (derived) and `routing{source:'manual'}`.
- If the agent fails the lane, it is refused with the missing groups.

**`router init --provider <p> --model <m>`**
1. Prints the store banner (3b715df2) first.
2. Refuses if `dispatch-router` already exists.
3. Calls `createAgent({name:'dispatch-router', description:'dispatch-cli selector (prompt_version=router-v1)', provider:{type,model}, systemPrompt: ROUTER_SYSTEM_PROMPT, mcpServers:{}, nativeTooling:{fs:false,shell:false,dispatch:false,hitl:false}, nativeWebTools:false})`.
4. `route` reads `prompt_version` back from the router's description, or records `unknown` for a custom `--router`.

**`plan show`** prints `routing` per milestone (AC6).

**`run` preflight** (`preflight.ts`, F5) refuses with a non-zero exit when either holds:
- `validateDagJson` has errors;
- any milestone has at least one operation and `agent === null`; code `milestone_agent_unassigned`.

The preflight is applied in the session `run` only. Applying it to one-shot `run` as well is H5.

## Behavioral contract: resume (b629c8c6 + 6afff610 AC5)

**Parking.** The orchestrator stamps two things:
- `task_id` on every entry (`orchestrator.ts` entry build ~1595-1615);
- `suspension.holder = {pid: process.pid, instance: runner.instanceId}`, derived from the runner (above). The entries `reconcileSuspendedUnits` appends carry `task_id` too.

**One pure lookup.** `parkedSuspensions(dag): Array<{slug, entry, suspension}>` is built from `latestEntryByMilestone` and exported from dispatch-orchestrator.
- It replaces `core.ts:129-144` and backs `statusCore`, `inbox`, `answer` and the reconciler (F7).

**Liveness.** Each suspension gets one label:

| Label | Condition |
|---|---|
| `live` | `holder.instance === runner.instanceId && runner.holds(taskId)` |
| `held-elsewhere` | otherwise, when `pidAlive(holder.pid)` is true (`process-guard.ts:56`) |
| `orphaned` | otherwise, or when `holder` is absent (a legacy or one-shot run) |

**`inbox`.** One line per parked milestone: `slug  <label>  <kind>  <question|tool>  task=<id>`.
- The question comes from the latest `HITL_SUSPENDED` event read through `events()`. That works for orphans too, because task_events is on disk (AC1).
- Until the engine event lands, it prints `question: unavailable (needs <new item>)`. It degrades loudly, per ADR-0002 D5.4.

**`answer <slug> <text> [--wait-ms N]`** (default N = 55000, `RESULT_MAX_WAIT_MS`)
- **live, agent-task:**
  1. `resume(taskId, token, text)`.
  2. `awaitTask` until terminal, re-suspended, or N elapses.
  3. Prints the status.
  4. The next `run` reconciles the milestone through the existing `reconcileSuspendedUnits` (`orchestrator.ts:1676`) (AC2).
- **held-elsewhere:** refused. Prints "held by session pid <pid>; answer there". It never calls `task_resume`.
- **orphaned:** refused by default, with the next step (H1). It never calls `task_resume` implicitly, because that call is the destructive path of F1.
- **kind 'fs-op'** (f4ceea85): `text` must be `approve` or `deny`. The answer is a dag.json delta through `update()`, never `task_resume`.
  - f4ceea85 owns that mutator.
  - Until f4ceea85 lands, `answer` refuses `fs-op` with "unsupported until f4ceea85".

**`events <slug> [--limit N] [--offset M]`**
- `events(latest entry.task_id for slug)`, which pages `task_events` (AC3).
- With no `task_id` (a legacy entry), it falls back to `suspension.taskId`; otherwise it refuses with "no recorded task".

**6afff610 AC5 replacement.**
- In the session, a suspended task prints `answer <slug> "<text>"`, not a raw `task_resume` command.
- `status`/api.ts:104-120 and core.ts:570-577 stop telling the user to call `task_resume` from another process. They print the liveness label instead.

**Reconnect interplay (cd33eab3).**
- `reconnect` mints a new `instanceId`.
- Before it does, the session lists every `live` suspension it would orphan and requires `--yes`.

## Independent segments

| Segment | Files | Depends on | Read / Out tok | Parallel with |
|---|---|---|---|---|
| **S-A** base-spec types, lanes, validate, schema | types.ts, lanes.ts, validate.ts, schema.json | none | 2.2k / 1.5k | S-B, S-C |
| **S-B** `IAgentControlPort` + `AgentMcpRunner` + mock | agent-runner.ts, mock-agent-runner.ts, index.ts | none (types are local) | 3.5k / 1.8k | S-A, S-C |
| **S-C** engine `HITL_SUSPENDED` event | agent-engine-orchestrator orchestrator.ts, validation/task.ts | none | 1.7k / 0.3k | S-A, S-B |
| **S-D** orchestrator `task_id`, holder, `parkedSuspensions` | orchestrator.ts, core.ts, api.ts | S-A, S-B | 3k / 0.8k | S-C |
| **S-E** route, router init, preflight | session/route.ts, router-prompt.ts, preflight.ts | S-A, S-B; 6afff610; be1e6ef3 (`route` edit variant); 91f591cf | 1.5k / 2.1k | S-F |
| **S-F** inbox, answer, events | session/hitl.ts | S-B, S-C (question), S-D; 6afff610 | 1.5k / 1.2k | S-E |

- **Wave 1:** S-A, S-B and S-C in parallel, startable now. They only add exports and break no caller.
- **Wave 2:** S-D.
- **Wave 3:** S-E and S-F in parallel, once 6afff610 lands.

**Ownership.** S-B is also what 6afff610 needs for `agent list`, `agent create` and `ask`. Recommend that 6afff610 consumes S-B, not a parallel implementation (the plan's runner-port rule, §3.5).

## Contracts at each boundary (both sides)

**Selector ↔ route**
- Request: a text prompt carrying a JSON object `{milestone:{slug,description,phase,lane|null}, candidates:[{name,description|null,grant[]}], reply_format:'{"agent":string,"rationale":string}'}`.
- Reply: the first JSON object in `Task.result`. Anything else is a refusal.

**route ↔ `update()`** (91f591cf / be1e6ef3)
- `DagEdit` gains `{kind:'route'; slug; agent; tool_grant: string[]; routing: MilestoneRouting}`.
- It throws `PlanConflictError` for an in-flight milestone, and the typed `UnknownMilestone` for an unknown slug.
- Every write goes through `update()`.

**answer ↔ agent-mcp**
- `task_resume {taskId, resumeToken, userInput}` (`server.ts:113-121`). It is sent only through the live instance.
- A `TASK_NOT_RESUMABLE` code is surfaced verbatim.

**engine ↔ dispatch.** `HITL_SUSPENDED` is read via `task_events`. dispatch never reads agents.db (ADR-0001 posture, as in e04a69e8).

**Escalation triggers.**
- Destructive action: `answer` on an orphan, and f4ceea85's fs approve.
- Concurrency: `route` versus a concurrent edit; `held-elsewhere` across two sessions (6afff610 AC6).
- Paid boundary: the selector under `--live --yes`, uncapped until e04a69e8.

## Test obligations

The test-author writes the tests. Per AC, at ADR-0009 lanes. Every e2e runs with `--sandbox`, an isolated cwd and a fake HOME, against the built agent-mcp and the b6b1f7d8 fake with F8's capture and script queue. There are no sleeps: waits are on responses, `result` `wait_ms`, child exit and stdout markers.

**Routing (af826533)**

| AC | Lane | Red run |
|---|---|---|
| AC1 | e2e; the fake scripts a pick of the second candidate; the captured request's system field contains the `router-v1` marker | a first-candidate variant; a variant that drops the shipped prompt |
| AC2 | e2e; asserts the captured body | a no-filter variant leaks the lane-failing agent |
| AC3 | e2e; the fake scripts an out-of-set name and non-JSON | an accept-any variant |
| AC4 | e2e; asserts the fake's request count | — |
| AC5 | e2e | an overwrite variant |
| AC6 | e2e; reads dag.json bytes | — |
| AC7 | e2e; reads the registry before and after; the router created by `router init` then sends the `router-v1` marker | an implicit-create variant |
| AC8 | e2e; request count = 0 and dag.json byte-equal | — |

- `deriveToolGrant` and `routingCandidates`: unit, table-driven, in dispatch-base-spec.

**Resume (b629c8c6)**

| AC | Lane | Red run |
|---|---|---|
| AC1 | e2e; the fake scripts `tool_use builtin__request_human_input {prompt:"confirm X"}`; `inbox` shows "confirm X" and `live` | revert S-C, so the question is unavailable |
| AC2 | e2e; `answer` then `run`; dag.json shows the milestone complete | — |
| AC3 | e2e; `events --limit 1` pages, with `has_more` true | — |
| Orphan safety | e2e (two processes): session A parks, then exits; session B's `answer` is refused and the task is still `awaiting_input` (read via `task_list`) | a variant that calls `task_resume` regardless shows the task `failed` |
| Held-elsewhere | e2e (two processes, stdout latch) | — |

- `parkedSuspensions` and the liveness labels: unit.

## Docs to update

- `entrypoint/dispatch-cli/README.md`: the session commands `route`, `router init`, `inbox`, `answer` and `events`, the liveness labels, and the routing field.
- dispatch-cli AGENTS.md.
- dispatch-base-spec README: `routing`, `task_id`, `deriveToolGrant`.
- agent-mcp README: the `HITL_SUSPENDED` event.
- The `status` JSDoc in api.ts:104-120 and core.ts:570-577 (F1).
- Plan §3.5 "HITL in S1" and §3.6 "carries its tools" (F3).
- 43126d09 guide.

## ADR check

No conflict.
- **ADR-0002:** F2 is fixed at the source (the engine event), and the consumer degrades loudly in the meantime.
- **ADR-0001 D3:** no env toggles. `--router` and `--wait-ms` are typed flags.
- **ADR-0004:** respected.
- **ADR-0008 D6:** an `ask` resolves through the existing chain. An orphan is never silently allowed or denied.

## Human decisions (not settled here)

- **H1 – Orphaned suspensions.** Options:
  - (a) refuse-only;
  - (b) `answer --abandon` calls `task_cancel`, and the next `run` reconciles the milestone as failed and injects a correction;
  - (c) allow `task_resume` knowing it fails the task.

  Recommend (b), which needs `taskCancel` to accept a resolver-less `awaiting_input` row. Not verified. Verified: agent-mcp startup re-enqueues only `pending` rows (`agent-mcp/src/index.ts:486-499`), so an orphan stays `awaiting_input` until it is resumed or cancelled.
- **H2 – The `deriveToolGrant` mapping table.** Points to settle:
  - fs → Read/Write/Edit;
  - shell → Bash;
  - anthropic + nativeWebTools → WebSearch/WebFetch;
  - `mcp__<key>__*`;
  - a declarative definition versus `agent_verify_mcp`, which spawns servers;
  - research lane eligibility depends on the optional provider;
  - verified: the dispatch backlog server key is literally `backlog` (`core.ts:~260`), so `mcp__backlog__*` satisfies the backlog lane;
  - the execution lane has zero session-created candidates while shell is off (until f4ceea85).
- **H3 – Who makes session units sessioned (F6).** Options:
  - the session stamps `dag.session_id` (one agent-mcp session for every agent?);
  - `AgentMcpRunner` lazily creates one agent-mcp session per agent for its lifetime.

  Without one of these, b629c8c6 AC4 is unreachable.
- **H4 – Milestones with no lane.** Should every agent be a candidate (recommended, printed as `unfiltered`), or should a lane be required for `--auto`?
- **H5 – Preflight scope.** Apply the new run preflight to one-shot `run` too? That changes the existing command's behaviour.
- **H7 – Router prompt delivery (unverified).** `agent_create` accepts `systemPrompt` (`validation/agent.ts:179`). `AgentDefinition.systemPrompt` is documented as a shim filled by `compileAgent()` at session start (`domain.ts:588-598`). Not verified: whether a created prompt survives that compile. If it does not, `router init` has to write through the prompt registry. The AC1/AC7 marker assertions catch either outcome.
- **H6 – Scope widening.** b629c8c6 now touches agent-engine-orchestrator (S-C) and dispatch-orchestrator (S-D) beyond `session/**`.

## Dependencies by uid

- **Routing:**
  - 6afff610 (session, connect);
  - be1e6ef3 (the `route` DagEdit variant must carry `tool_grant` and `routing`; this is an interface request);
  - 91f591cf (`update()`);
  - 3b715df2 (banner, `--sandbox`);
  - b6b1f7d8 + F8 (fixture);
  - 17eee8c6 (price feed).
  - e04a69e8 is optional: it caps selector spend.
- **Resume:**
  - 6afff610;
  - b6b1f7d8 + F8;
  - cd33eab3 (reconnect prompt);
  - f4ceea85 (`fs-op` kind, which this spec reserves);
  - a new item for S-C and the F1 bug.

## Unfiled items for the lead (I made no backlog writes)

1. **Bug (F1).** `status`, the api.ts JSDoc and 6afff610 AC5 direct users to `task_resume` from another process. That fails the task permanently.
2. **Feature (F2 / S-C).** The engine does not persist the HITL question in a readable form.
3. **Bug (F5).** `run` never validates the DAG. A milestone with operations and `agent: null` dispatches as `agent_name ''`.
4. **Debt (F7).** There are duplicate suspension lookups.
5. **Edits to af826533's body:**
   - F3: "carries its tools" is false;
   - `tool_grant` must be written with `agent`;
   - dry mode needs `agent_list`.
6. **Gap in b6b1f7d8 (F8).** AC3 is missing capture and the script queue. AC4's price-pull wording is stale.
7. **Schema drift.** The `dag-v5.schema.json` `dispatchLogEntry` lacks `suspension`.

