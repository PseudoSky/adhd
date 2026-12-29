/// <reference types='vitest' />
import baseConfig from './vite.config';
import { defineE2eConfig } from '../../../tools/vite-plugins/e2e-config.mjs';

/**
 * Cross-process lane of `dispatch-serializer-json`: runs ONLY `test/e2e/**\/*.e2e.ts`, the
 * write-lock cases that spawn real OS processes (docs/decisions/0009-test-lanes-unit-vs-e2e.md).
 * The lane mechanics live in the shared factory `tools/vite-plugins/e2e-config.mjs`.
 */
export default defineE2eConfig(baseConfig, __dirname);
