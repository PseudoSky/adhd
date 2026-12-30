## 0.0.6 (2026-12-30)

### 🩹 Fixes

- **ci:** preserve pipeline input and verify sandbox isolation ([9c4322485](https://github.com/PseudoSky/adhd/commit/9c4322485))
- **ci:** align Linux sandbox test prerequisites and assertions ([37a3e4850](https://github.com/PseudoSky/adhd/commit/37a3e4850))

### ❤️ Thank You

- Sky

## 0.0.5 (2026-10-15)

### 🚀 Features

- **agent-engine-orchestrator:** shell tool guidance lists generated allowlist, unavailable commands and verified curl title/heading recipes (R7-guidance AC1-AC3) ([11d757f4](https://github.com/PseudoSky/adhd/commit/11d757f4))
- **agent-mcp:** default shell can curl; open egress via loopback allow-all proxy (R5-WEB-SIMPLE AC1-AC6) ([e707c788](https://github.com/PseudoSky/adhd/commit/e707c788))
- **agent-core-native-tooling:** surface shell exit status via a PATH launcher shim, parsed by the engine (61358b6f AC1-AC13) ([94b48cce](https://github.com/PseudoSky/adhd/commit/94b48cce))
- **agent-core-native-tooling:** ship a default shell command allowlist (ADR-0008 D5) ([7f779174](https://github.com/PseudoSky/adhd/commit/7f779174))

### 🩹 Fixes

- **agent-core-native-tooling:** drop sed, node, python3 from the default shell allowlist and document it (7f779174 S1 follow-through, 61358b6f) ([45090f87](https://github.com/PseudoSky/adhd/commit/45090f87))

### ❤️ Thank You

- pseudosky

## 0.0.4 (2026-10-11)

### 🩹 Fixes

- **agent-core-native-tooling:** e2e stays cached (lane rule 3) but hashes the srt version (0ba70e47 L6) ([023fe725](https://github.com/PseudoSky/adhd/commit/023fe725))
- **agent-core-native-tooling:** e2e teardown/timeouts/determinism, uncached e2e, README exposure note, AC4 docs contract (0ba70e47) ([74a92137](https://github.com/PseudoSky/adhd/commit/74a92137))
- **agent-core-native-tooling:** merge ctx.env allowlist value with proxy keys (0ba70e47 AC3a) ([fbc6adcd](https://github.com/PseudoSky/adhd/commit/fbc6adcd))
- **agent-core-native-tooling:** pass srt proxy env through to the shell server children (0ba70e47 AC1 AC3 AC4) ([fcee9367](https://github.com/PseudoSky/adhd/commit/fcee9367))

### ❤️ Thank You

- pseudosky

## 0.0.3 (2026-10-11)

### 🩹 Fixes

- **agent-mcp:** preserve CRLF line endings across fs edit_file/write_file (8dd148cf R3-EOL AC1-AC4) ([ae270f99](https://github.com/PseudoSky/adhd/commit/ae270f99))

### ❤️ Thank You

- pseudosky

## 0.0.2 (2026-10-07)

### 🚀 Features

- **nx-build:** release/CI/toolchain integrity gates (a4d346ae df9de4da 8c0c314e 255394d0 b83f167d 420a7051 e92e2b92 7b7d5e38 ddceb069) ([35bbcbf0](https://github.com/PseudoSky/adhd/commit/35bbcbf0))
- **agent:** pass the adopted shell server's ALLOW_PATTERNS through ([f74e9b05](https://github.com/PseudoSky/adhd/commit/f74e9b05))
- **agent-mcp,agent-core-native-tooling:** portable multi-root fs + caller-supplied cwd + global allowed-root map (ADR-0008 D4/D7/D8) ([99f43c07](https://github.com/PseudoSky/adhd/commit/99f43c07))
- **agent-mcp:** single task-time resolution for nativeTooling, merge precedence (NAT-TOOL-4) ([740f8325](https://github.com/PseudoSky/adhd/commit/740f8325))
- **agent-core-native-tooling:** adopt fs + tumf shell + srt; retire authored shell (NAT-TOOL-8) ([db17316f](https://github.com/PseudoSky/adhd/commit/db17316f))

### 🩹 Fixes

- **agent-mcp:** assert pinned node fs launch + pinned shell, drop npm registry from srt allowlist, connectTimeoutMs type, docs (c9f0a791) ([b9ab73bc](https://github.com/PseudoSky/adhd/commit/b9ab73bc))
- **agent-core-native-tooling:** launch fs server via pinned dep with node, pin shell server (c9f0a791) ([7c03b553](https://github.com/PseudoSky/adhd/commit/7c03b553))
- **agent-core-native-tooling:** wire typecheck-spec ratchet; fix 4 spec type errors ([a49d4fbe](https://github.com/PseudoSky/adhd/commit/a49d4fbe))
- **agent-core-native-tooling:** shell.root under the portable-hint contract; harden alias lookup; legacy dispatch-self env fallback ([cb62e203](https://github.com/PseudoSky/adhd/commit/cb62e203))
- **agent-mcp,dispatch-cli,agent-engine-orchestrator:** wire nativeTooling config + single self producer + per-run srt policy (bucket A) ([1cf338b0](https://github.com/PseudoSky/adhd/commit/1cf338b0))
- **agent,environment:** static-review bucket B — declarative session snapshot, drop denyCommands, cache+freeze permission map ([1749a443](https://github.com/PseudoSky/adhd/commit/1749a443))
- **agent-mcp:** retain legacy mcp-shell security.yaml; restore f141baad guard (NAT-TOOL-4) ([102414c6](https://github.com/PseudoSky/adhd/commit/102414c6))
- **agent-core-native-tooling:** matchPermission matches tool NAMES, never command text ([be2c0041](https://github.com/PseudoSky/adhd/commit/be2c0041))
- **agent-core-native-tooling:** resolve workspace dep from built declaration; drop re-basing --baseUrl ([d97a8836](https://github.com/PseudoSky/adhd/commit/d97a8836))

### ❤️ Thank You

- pseudosky

## 0.0.1

Initial release. Core resolver + thin tool-name permission matcher for the
standardized native toolset (ADR-0008 D2/D4/D5): `resolveNativeTooling`,
`matchPermission`, and the fs/shell/dispatch server catalog. CommonJS-only
(`adhd ADR-0003`).
