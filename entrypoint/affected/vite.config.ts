import { defineConfig } from 'vitest/config';
import { UNIT_FILE_INCLUDES } from '../../tools/vite-plugins/e2e-globs.mjs';
import { nxViteTsPathsPre } from '../../tools/vite-plugins/source-resolution.mjs';
import { vitestTestDefaults } from '../../tools/vite-plugins/vitest-pool-defaults.mjs';

export default defineConfig({
  root: __dirname,
  plugins: [nxViteTsPathsPre()],
  test: {
    ...vitestTestDefaults,
    include: UNIT_FILE_INCLUDES,
    environment: 'node',
  },
});
