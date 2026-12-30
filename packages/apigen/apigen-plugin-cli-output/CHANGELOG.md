## 0.2.13 (2026-12-30)

This was a version bump only for apigen-plugin-cli-output to align it with other projects, there were no code changes.

## 0.2.12 (2026-12-26)

### 🩹 Fixes

- **deps:** require sox-telemetry 0.4.4 ([3c58801c3](https://github.com/PseudoSky/adhd/commit/3c58801c3)). sonic-boom is not changed for installers: pino 10.3.1 still resolves sonic-boom 4.x (4.2.1); the stderr hang is fixed in `@adhd/apigen-engine-runtime` 0.3.7.

### ❤️ Thank You

- pseudosky

## 0.2.11 (2026-10-27)

This was a version bump only for apigen-plugin-cli-output to align it with other projects, there were no code changes.

## 0.2.10 (2026-10-21)

This was a version bump only for apigen-plugin-cli-output to align it with other projects, there were no code changes.

## 0.2.9 (2026-10-15)

This was a version bump only for apigen-plugin-cli-output to align it with other projects, there were no code changes.

## 0.2.8 (2026-10-03)

### 🚀 Features

- **backlog:** rewire onto @adhd/sox-telemetry 0.4.1 and prove the six tracing tags on one record ([580399a7](https://github.com/PseudoSky/adhd/commit/580399a7))
- **apigen-plugin-tracing:** require serviceName and namespace backlog tracing as adhd ([8d18a082](https://github.com/PseudoSky/adhd/commit/8d18a082))

### 🩹 Fixes

- **apigen:** engine-supplied Call.transport + real-transport tracing e2e ([509ee4c7](https://github.com/PseudoSky/adhd/commit/509ee4c7))

### ❤️ Thank You

- pseudosky

## 0.2.7 (2026-09-29)

### 🚀 Features

- **backlog:** C8 — closed primitives, readable catalogs, self-describing surface ([5e8cb041](https://github.com/PseudoSky/adhd/commit/5e8cb041))

### 🩹 Fixes

- **workspace:** restore the publish gate's heavy lane and canonicalise the gate ([45532731](https://github.com/PseudoSky/adhd/commit/45532731))
- **apigen-plugin-cli-output:** render CLI help flags per route, not a false per-field claim ([8493e35a](https://github.com/PseudoSky/adhd/commit/8493e35a))

### ❤️ Thank You

- pseudosky

## 0.2.5 (2026-09-26)

### 🚀 Features

- **vite-plugins:** absorb perf/test-resolve-fix — test-time @adhd/\* source resolution ([3e344506](https://github.com/PseudoSky/adhd/commit/3e344506))

### 🩹 Fixes

- **nx:** reconcile main's e2e lane with the flat ESLint config + fix missing-deps ([cf72a2ab](https://github.com/PseudoSky/adhd/commit/cf72a2ab))
- **vite:** restore import.meta.url in CJS output under vite 8 ([7916e639](https://github.com/PseudoSky/adhd/commit/7916e639))
- **nx:** finish the ESLint v9 flat-config migration and unblock the gate ([53f4ff3e](https://github.com/PseudoSky/adhd/commit/53f4ff3e))

### ❤️ Thank You

- pseudosky

## 0.2.4 (2026-09-24)

### 🚀 Features

- **apigen:** let a CLI host derive its process exit code from the result

- **backlog:** INTERFACE_v2 consolidation — six-verb surface, web UI (search/stats/batch/edit), stats API (citationCount, closedAt, summary scope + window)

### 🩹 Fixes

- **apigen:** accept camelCase flag spellings as aliases in the flag table

- **apigen-cli:** batch nested-input CLI/HTTP wiring, sandbox isolation leaks, morph-walk index-signature regression

- **apigen-plugin-cli-output:** detect a root union by oneOf, not by a discriminator that is no longer emitted

### ❤️ Thank You

- parity-harness-self-test
- pseudosky
- Sky

## 0.2.3 (2026-08-07)

### 🚀 Features

- **apigen:** schema-driven worked examples for MCP tool descriptions + validation errors

### 🩹 Fixes

- **apigen-cli:** restore 2768 files mass-deleted by 0117eb22 (BUG-APIGEN-052)

### ❤️ Thank You

- parity-harness-self-test
- pseudosky

## 0.2.2 (2026-07-30)

### 🩹 Fixes

- **apigen:** schema extraction required-array + CLI mount/discriminated-union gaps

### ❤️ Thank You

- pseudosky

## 0.2.1 (2026-07-28)

This was a version bump only for apigen-plugin-cli-output to align it with other projects, there were no code changes.

## 0.1.7 (2026-07-25)

### 🔥 Performance

- **test:** bound vitest thread pools to curb CPU oversubscription (DEBT-TEST-CPU-OVERSUBSCRIBED-001)

### ❤️ Thank You

- pseudosky

## 0.1.6 (2026-07-25)

### 🔥 Performance

- **test:** bound vitest thread pools to curb CPU oversubscription (DEBT-TEST-CPU-OVERSUBSCRIBED-001)

### ❤️ Thank You

- pseudosky

## 0.1.5 (2026-07-24)

This was a version bump only for apigen-plugin-cli-output to align it with other projects, there were no code changes.

## 0.1.4 (2026-07-24)

### 🚀 Features

- **apigen-plugin-cli-output:** migrate to TransportAdapter over OpPlan.cliFlags

### 🩹 Fixes

- **apigen-plugin-cli-output:** reword run.ts doc comments to avoid literal "project(" substring

### ❤️ Thank You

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

- **apigen-engine-runtime:** BUG-APIGEN-030 — register x-apigen-\* / discriminator as known Ajv keywords

- **apigen:** BUG-APIGEN-031 — CLI generate output JSON.parse array/object domain params

- **environment:** correct agent-mcp plugins at: classification (build->runtime)

- **apigen:** externalize real npm deps in vite builds — 10 packages shipped broken dist bundles (\_\_filename/timeOrigin crash)

### ❤️ Thank You

- pseudosky

## 0.1.2 (2026-07-23)

### 🚀 Features

- session batch — dispatch tool-exec + provider routing, publish hygiene, agent/env/apigen fixes

- **release:** nx release independent versioning + verify-dist-load publish gate (Agent 2)

### 🩹 Fixes

- resolve build errors from workspace-cleanup merge — unterminated strings, path mappings, lint

- **apigen:** update remaining @adhd/apigen-runtime refs → apigen-engine-runtime

- **apigen:** update remaining stale @adhd/apigen-errors, core, logical refs

- **apigen-engine-runtime:** BUG-APIGEN-030 — register x-apigen-\* / discriminator as known Ajv keywords

- **apigen:** BUG-APIGEN-031 — CLI generate output JSON.parse array/object domain params

- **environment:** correct agent-mcp plugins at: classification (build->runtime)

- **apigen:** externalize real npm deps in vite builds — 10 packages shipped broken dist bundles (\_\_filename/timeOrigin crash)

### ❤️ Thank You

- pseudosky
