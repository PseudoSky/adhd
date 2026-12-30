## 0.3.9 (2026-12-30)

### 🩹 Fixes

- **apigen-plugin-mcp:** SIGTERM exits a stdio server whose client keeps stdin open ([aa34c2469](https://github.com/PseudoSky/adhd/commit/aa34c2469))

### ❤️ Thank You

- pseudosky

## 0.3.8 (2026-12-27)

### 🩹 Fixes

- **apigen-plugin-mcp:** a stdio server now exits on SIGTERM while its client keeps stdin open ([aa34c2469](https://github.com/PseudoSky/adhd/commit/aa34c2469))

### ❤️ Thank You

- pseudosky

## 0.3.7 (2026-12-26)

### 🩹 Fixes

- **deps:** require sox-telemetry 0.4.4 ([3c58801c3](https://github.com/PseudoSky/adhd/commit/3c58801c3)). sonic-boom is not changed for installers: pino 10.3.1 still resolves sonic-boom 4.x (4.2.1); the stderr hang is fixed in `@adhd/apigen-engine-runtime` 0.3.7.

### ❤️ Thank You

- pseudosky

## 0.3.6 (2026-10-27)

This was a version bump only for apigen-plugin-mcp to align it with other projects, there were no code changes.

## Unreleased

### 🚀 Features

- `options.terminal`: serve `RunInput.operations` through a dispatch terminal (gateway or proxy routes) with flat `arguments`, the `--use` Layer stack around the terminal, and `CallToolResult` results passed through unchanged.
- `options.hostTransport`: serve `stdio` mode over a caller-supplied MCP SDK `Transport`.
- `options.serverInfo`: override the identity advertised in the `initialize` response.

## 0.3.5 (2026-10-21)

### 🩹 Fixes

- **apigen-plugin-mcp:** route generateIndex literals through the shared engine-naming escapers ([933992e0](https://github.com/PseudoSky/adhd/commit/933992e0))
- **apigen-plugin-mcp:** update generate ([754f49fd](https://github.com/PseudoSky/adhd/commit/754f49fd))
- **apigen-plugin-mcp:** sanitise generated identifiers from package ids in generate ([a286b457](https://github.com/PseudoSky/adhd/commit/a286b457))

### ❤️ Thank You

- pseudosky

## 0.3.4 (2026-10-15)

This was a version bump only for apigen-plugin-mcp to align it with other projects, there were no code changes.

## 0.3.3 (2026-10-09)

### 🩹 Fixes

- **agent-mcp:** bind loopback 127.0.0.1 by default; apigen hosts and generated servers too (5989ed90) ([c079e826](https://github.com/PseudoSky/adhd/commit/c079e826))

### ❤️ Thank You

- pseudosky

## 0.3.2 (2026-10-03)

### 🚀 Features

- **backlog:** rewire onto @adhd/sox-telemetry 0.4.1 and prove the six tracing tags on one record ([580399a7](https://github.com/PseudoSky/adhd/commit/580399a7))
- **apigen-plugin-tracing:** require serviceName and namespace backlog tracing as adhd ([8d18a082](https://github.com/PseudoSky/adhd/commit/8d18a082))

### 🩹 Fixes

- **apigen:** engine-supplied Call.transport + real-transport tracing e2e ([509ee4c7](https://github.com/PseudoSky/adhd/commit/509ee4c7))
- **workspace:** restore the publish gate's heavy lane and canonicalise the gate ([45532731](https://github.com/PseudoSky/adhd/commit/45532731))

### ❤️ Thank You

- pseudosky

## 0.3.0 (2026-09-26)

### 🚀 Features

- **vite-plugins:** absorb perf/test-resolve-fix — test-time @adhd/* source resolution ([3e344506](https://github.com/PseudoSky/adhd/commit/3e344506))

### 🩹 Fixes

- ⚠️  **apigen:** regenerate the ADR-0004 golden snapshot, add the MAJOR release note, clear the format gate ([1fea3c2f](https://github.com/PseudoSky/adhd/commit/1fea3c2f))
- **apigen:** rebase onto main — flip [BUG-APIGEN-059] to ADR-0004 semantics ([a8009900](https://github.com/PseudoSky/adhd/commit/a8009900))
- **apigen:** ADR-0004 — MCP tool output is the flat content payload ([7896594d](https://github.com/PseudoSky/adhd/commit/7896594d))
- **apigen-plugin-mcp:** remediate NO-GO review of run() lifecycle (HIGH-1..4, LOW-a/b/c) ([14685c1b](https://github.com/PseudoSky/adhd/commit/14685c1b))
- **apigen-plugin-mcp:** settle run() without a signal, surface HTTP bind failures, memoize listTools ([7a147817](https://github.com/PseudoSky/adhd/commit/7a147817))
- **nx:** reconcile main's e2e lane with the flat ESLint config + fix missing-deps ([cf72a2ab](https://github.com/PseudoSky/adhd/commit/cf72a2ab))
- **vite:** restore import.meta.url in CJS output under vite 8 ([7916e639](https://github.com/PseudoSky/adhd/commit/7916e639))
- **nx:** finish the ESLint v9 flat-config migration and unblock the gate ([53f4ff3e](https://github.com/PseudoSky/adhd/commit/53f4ff3e))

### ⚠️  Breaking Changes

- **apigen:** regenerate the ADR-0004 golden snapshot, add the MAJOR release note, clear the format gate  ([1fea3c2f](https://github.com/PseudoSky/adhd/commit/1fea3c2f))
  McpOutputAdapter.wrapped (exported from
  @adhd/apigen-engine-runtime and @adhd/apigen-plugin-mcp) kept its name but
  inverted its meaning (true now means "the return is already a top-level object,
  emit the value as flat structuredContent", not "wrapped under result"), and an
  MCP tool return that is not a top-level object no longer emits an outputSchema
  or structuredContent. This is semver-MAJOR for those two packages; republish
  them first per ADR-0004 D6.

### ❤️ Thank You

- pseudosky

## 0.2.4 (2026-09-24)


### 🚀 Features

- **backlog:** INTERFACE_v2 consolidation — six-verb surface, web UI (search/stats/batch/edit), stats API (citationCount, closedAt, summary scope + window)


### 🩹 Fixes

- **backlog:** unblock backlog:build — author/reporter TS2339 + wire MCP identity


### ❤️  Thank You

- parity-harness-self-test
- pseudosky
- Sky

## 0.2.3 (2026-08-07)


### 🚀 Features

- **apigen:** schema-driven worked examples for MCP tool descriptions + validation errors


### 🩹 Fixes

- **apigen-cli:** restore 2768 files mass-deleted by 0117eb22 (BUG-APIGEN-052)


### ❤️  Thank You

- parity-harness-self-test
- pseudosky

## 0.2.2 (2026-07-30)


### 🚀 Features

- **apigen:** generic batch/bulk fan-out operations (FEAT-APIGEN-BULK-OPS-001)


### ❤️  Thank You

- pseudosky

## 0.2.1 (2026-07-28)

This was a version bump only for apigen-plugin-mcp to align it with other projects, there were no code changes.

## 0.1.6 (2026-07-25)


### 🩹 Fixes

- **apigen,backlog:** killable serve, configurable namespace, flaky test + log spam


### 🔥 Performance

- **test:** bound vitest thread pools to curb CPU oversubscription (DEBT-TEST-CPU-OVERSUBSCRIBED-001)


### ❤️  Thank You

- pseudosky

## 0.1.5 (2026-07-24)

This was a version bump only for apigen-plugin-mcp to align it with other projects, there were no code changes.

## 0.1.4 (2026-07-24)


### 🩹 Fixes

- **apigen-plugin-mcp:** compose validate-layer + migrate to TransportAdapter (BUG-APIGEN-SERVE-CORE-001)


### ❤️  Thank You

- pseudosky

## 0.1.3 (2026-07-23)


### 🚀 Features

- session batch — dispatch tool-exec + provider routing, publish hygiene, agent/env/apigen fixes

- **release:** nx release independent versioning + verify-dist-load publish gate (Agent 2)

- **apigen:** canonical route/tool-name projection across transports; serve + generate() + import-specifier fixes


### 🩹 Fixes

- resolve build errors from workspace-cleanup merge — unterminated strings, path mappings, lint

- **apigen:** update remaining @adhd/apigen-runtime refs → apigen-engine-runtime

- **apigen:** update remaining stale @adhd/apigen-errors, core, logical refs

- **apigen:** BUG-APIGEN-017/018/019/020 — MCP tool-schema hardening bundle

- **environment:** correct agent-mcp plugins at: classification (build->runtime)

- **apigen:** externalize real npm deps in vite builds — 10 packages shipped broken dist bundles (__filename/timeOrigin crash)


### ❤️  Thank You

- pseudosky

## 0.1.2 (2026-07-23)


### 🚀 Features

- session batch — dispatch tool-exec + provider routing, publish hygiene, agent/env/apigen fixes

- **release:** nx release independent versioning + verify-dist-load publish gate (Agent 2)


### 🩹 Fixes

- resolve build errors from workspace-cleanup merge — unterminated strings, path mappings, lint

- **apigen:** update remaining @adhd/apigen-runtime refs → apigen-engine-runtime

- **apigen:** update remaining stale @adhd/apigen-errors, core, logical refs

- **apigen:** BUG-APIGEN-017/018/019/020 — MCP tool-schema hardening bundle

- **environment:** correct agent-mcp plugins at: classification (build->runtime)

- **apigen:** externalize real npm deps in vite builds — 10 packages shipped broken dist bundles (__filename/timeOrigin crash)


### ❤️  Thank You

- pseudosky