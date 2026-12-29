/// <reference types='vitest' />
import baseConfig from './vite.config';
import { defineE2eConfig } from '../../../tools/vite-plugins/e2e-config.mjs';

/**
 * Real-socket TLS lane of `stealth-core-browser`: runs ONLY `test/e2e/**\/*.e2e.ts`, the loopback
 * TLS server that captures the real ClientHello (JA3/JA4) of the impersonating transport. The
 * lane mechanics live in the shared factory `tools/vite-plugins/e2e-config.mjs`.
 */
export default defineE2eConfig(baseConfig, __dirname);
