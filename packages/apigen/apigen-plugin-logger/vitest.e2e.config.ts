/// <reference types='vitest' />
import baseConfig from './vite.config';
// @ts-expect-error -- the shared helper is untyped .mjs
import { defineE2eConfig } from '../../../tools/vite-plugins/e2e-config.mjs';

/** Subprocess lane: `logger-epipe.e2e.ts` runs the plugin in real child processes. */
export default defineE2eConfig(baseConfig, __dirname);
