/// <reference types='vitest' />
import baseConfig from './vite.config';
import { defineE2eConfig } from '../../tools/vite-plugins/e2e-config.mjs';

/**
 * Real-socket TLS lane of `stealth-search`: runs ONLY `test/e2e/**\/*.e2e.ts`, the loopback TLS
 * server that proves the search path sends the selected fingerprint profile through the real
 * impersonating transport. The lane mechanics live in the shared factory `tools/vite-plugins/e2e-config.mjs`.
 */
export default defineE2eConfig(baseConfig, __dirname);
