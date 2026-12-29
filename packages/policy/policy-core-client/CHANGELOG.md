## 0.0.2 (2026-12-28)

### 🚀 Features

- **apigen-engine-gateway:** carry the upstream MCP tool description and outputSchema through Operation.tool to the host listing ([16a2b4fde](https://github.com/PseudoSky/adhd/commit/16a2b4fde))
- **policy-core-client:** operation ids in policy tool values use the / separator; a pre-BA-5 dotted id fails to load naming the / id, and draft writes / ids ([c356bcae9](https://github.com/PseudoSky/adhd/commit/c356bcae9))
- **policy-core-client:** service operations, ctx, layer sources, draft and decider (T05) ([cf9392f46](https://github.com/PseudoSky/adhd/commit/cf9392f46))
- **policy-core-client:** evaluate, resolve, explain and narrow (T04) ([575f2bbce](https://github.com/PseudoSky/adhd/commit/575f2bbce))
- **policy-core-client:** pure compile, canonical hash, load and memo (T03) ([12b45fafc](https://github.com/PseudoSky/adhd/commit/12b45fafc))
- **policy-core-client:** spec types and policy/compiled JSON schemas (T02) ([1b4e6fb91](https://github.com/PseudoSky/adhd/commit/1b4e6fb91))
- **policy:** scaffold policy domain, policy-core-client, policy entrypoint and apigen-plugin-policy ([e6cfb9ec2](https://github.com/PseudoSky/adhd/commit/e6cfb9ec2))

### 🩹 Fixes

- **policy-core-client:** tool ids are canonical operation ids via an injected canonicalToolId seam; apigen-core-client exports renderIdSegment and canonicalOperationId; migrate rewrites fs.read_file and fs/read_file to fs/read-file ([a233bafe6](https://github.com/PseudoSky/adhd/commit/a233bafe6))
- **policy-core-client:** point the vitest target at vite.config.mts so its config loads ([3fe90adb2](https://github.com/PseudoSky/adhd/commit/3fe90adb2))
- **policy-core-client:** stat-signature layer cache, walk-up stopAt, draft secret patterns and list args, node test environment (C6, C7, C8, C11) ([8b9889868](https://github.com/PseudoSky/adhd/commit/8b9889868))
- **policy-core-client:** fail closed on unevaluable rules, narrow supplied keys, own-property schema checks, present-only defaults (C1, C2, C3, C5, C8, C9) ([a4c207a2b](https://github.com/PseudoSky/adhd/commit/a4c207a2b))
- **policy-core-client:** name draft's injected ctx parameter ctx and make all-optional inputs optional so apigen derives the right command surface ([3800bec00](https://github.com/PseudoSky/adhd/commit/3800bec00))
- **policy-core-client:** absent attribute makes every context comparison false, including negative operators (AT-10) ([675b45b1d](https://github.com/PseudoSky/adhd/commit/675b45b1d))

### ❤️ Thank You

- pseudosky
