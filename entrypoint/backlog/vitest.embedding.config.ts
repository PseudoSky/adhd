/// <reference types='vitest' />
import { configDefaults } from 'vitest/config';
import e2eConfig, { realEmbeddingSpecs } from './vitest.e2e.config';

if (process.env.GITHUB_ACTIONS === 'true') {
  throw new Error('Real embedding inference is local-only.');
}

export default {
  ...e2eConfig,
  cacheDir: `${e2eConfig.cacheDir}-embedding`,
  test: {
    ...e2eConfig.test,
    include: realEmbeddingSpecs,
    exclude: configDefaults.exclude,
  },
};
