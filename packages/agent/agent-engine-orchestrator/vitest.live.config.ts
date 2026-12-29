/// <reference types='vitest' />
import config, { liveClaudeSpecs } from './vitest.e2e.config';

if (
  process.env.GITHUB_ACTIONS === 'true' ||
  process.env.ADHD_CLAUDECLI_LIVE !== '1'
) {
  throw new Error(
    'Set ADHD_CLAUDECLI_LIVE=1 for an authorized local live-provider run.',
  );
}

export default {
  ...config,
  test: {
    ...config.test,
    include: liveClaudeSpecs,
    exclude: config.test.exclude.filter(
      (path) => !liveClaudeSpecs.includes(path),
    ),
  },
};
