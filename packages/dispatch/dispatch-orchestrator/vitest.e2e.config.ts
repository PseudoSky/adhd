/// <reference types='vitest' />
import baseConfig from './vite.config';
import { defineE2eConfig } from '../../../tools/vite-plugins/e2e-config.mjs';

/**
 * Subprocess / real-server E2E lane for this project (backlog 8a00b338, superseding 786005c1;
 * docs/decisions/0009-test-lanes-unit-vs-e2e.md).
 *
 * Runs ONLY the `test/e2e/**\/*.e2e.ts` files (E2E_FILE_INCLUDES). The unit `test` lane matches
 * only `test/unit/**\/*.spec.ts(x)` (UNIT_FILE_INCLUDES in `vite.config.ts`), so no file is in
 * both lanes. Reached by `nx affected -t e2e --parallel=1` as its own pipeline stage, never in
 * `nx test`; no env gate. The factory `tools/vite-plugins/e2e-config.mjs` owns the lane mechanics
 * (include narrowing, distinct cache and coverage). Per ADR-0008:32 any e2e that spawns agent-mcp
 * passes an isolated cwd and a fake HOME.
 */
export default defineE2eConfig(baseConfig, __dirname);
