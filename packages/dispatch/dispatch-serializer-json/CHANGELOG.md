## 0.1.6 (2026-12-30)

### 🩹 Fixes

- **dispatch-cli:** validate, eligible and status report a non-DAG file instead of a TypeError (5ee17367) ([3b54f48bf](https://github.com/PseudoSky/adhd/commit/3b54f48bf))
- **dispatch:** serialize dag.json read-modify-write so concurrent writers keep each other's updates (19e60859) ([11398bb17](https://github.com/PseudoSky/adhd/commit/11398bb17))

### ❤️ Thank You

- pseudosky

## 0.1.5 (2026-10-21)

### 🩹 Fixes

- **dispatch-orchestrator:** review corrections for dag lock reclaim and serializer cleanup (0b80a7b5) ([59e3628a](https://github.com/PseudoSky/adhd/commit/59e3628a))
- **dispatch-orchestrator:** reclaim stale dispatch locks without deleting a competitor's lock, unique temp files in dag serializer, dry runs take the dag lock (0b80a7b5) ([108f0a2d](https://github.com/PseudoSky/adhd/commit/108f0a2d))

### ❤️ Thank You

- pseudosky

## 0.1.4 (2026-10-07)

### 🚀 Features

- **agent-core-provider:** merge provider representations into one registry + shared PartialBinding (d3f1f787 D-G(1)) ([eabd654c](https://github.com/PseudoSky/adhd/commit/eabd654c))

### ❤️ Thank You

- pseudosky

## 0.1.2 (2026-09-26)

### 🚀 Features

- **vite-plugins:** absorb perf/test-resolve-fix — test-time @adhd/* source resolution ([3e344506](https://github.com/PseudoSky/adhd/commit/3e344506))

### 🩹 Fixes

- **vite:** restore import.meta.url in CJS output under vite 8 ([7916e639](https://github.com/PseudoSky/adhd/commit/7916e639))
- **nx:** finish the ESLint v9 flat-config migration and unblock the gate ([53f4ff3e](https://github.com/PseudoSky/adhd/commit/53f4ff3e))

### ❤️ Thank You

- pseudosky

## 0.1.1 (2026-09-24)


### 🩹 Fixes

- **apigen-cli:** restore 2768 files mass-deleted by 0117eb22 (BUG-APIGEN-052)


### ❤️  Thank You

- parity-harness-self-test
- pseudosky
- Sky

## 0.0.6 (2026-07-25)


### 🔥 Performance

- **test:** bound vitest thread pools to curb CPU oversubscription (DEBT-TEST-CPU-OVERSUBSCRIBED-001)


### ❤️  Thank You

- pseudosky

## 0.0.5 (2026-07-24)

This was a version bump only for dispatch-serializer-json to align it with other projects, there were no code changes.

## 0.0.4 (2026-07-24)

This was a version bump only for dispatch-serializer-json to align it with other projects, there were no code changes.

## 0.0.3 (2026-07-23)


### 🚀 Features

- session batch — dispatch tool-exec + provider routing, publish hygiene, agent/env/apigen fixes

- **dispatch-serializer-json:** JSON file serializer with atomic writes

- **release:** nx release independent versioning + verify-dist-load publish gate (Agent 2)


### 🩹 Fixes

- resolve build errors from workspace-cleanup merge — unterminated strings, path mappings, lint


### ❤️  Thank You

- pseudosky

## 0.0.2 (2026-07-23)


### 🚀 Features

- session batch — dispatch tool-exec + provider routing, publish hygiene, agent/env/apigen fixes

- **dispatch-serializer-json:** JSON file serializer with atomic writes

- **release:** nx release independent versioning + verify-dist-load publish gate (Agent 2)


### 🩹 Fixes

- resolve build errors from workspace-cleanup merge — unterminated strings, path mappings, lint


### ❤️  Thank You

- pseudosky