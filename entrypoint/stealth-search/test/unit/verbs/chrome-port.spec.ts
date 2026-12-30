/**
 * guards: search addresses port 9222 while the one running Chrome is on another port, so it fails or starts a second one
 * tier: S
 * teeth: red: npx vitest run test/unit/verbs/chrome-port.spec.ts -> 1 failed, with the unpinned endpoint fixed at 9222
 */
import { describe, expect, it } from 'vitest';
import { makeFakeCore, makeWorld } from '../../helpers/verbs/harness.js';

function world() {
  const core = makeFakeCore();
  const ensured: number[] = [];
  core.core.ensureChrome = async (_host, port) => void ensured.push(port);
  core.core.ensureAnyChrome = async () => {
    ensured.push(9223);
    return 9223;
  };
  const w = makeWorld({ core });
  return { w, core, ensured };
}

const run = async (port?: number) => {
  const { w, core, ensured } = world();
  await w.svc
    .search({ provider: 'pypi', query: 'q', ...(port === undefined ? {} : { port }) })
    .catch(() => undefined);
  return { ensured, hosts: core.opened.map((o) => o.cdpHost) };
};

describe('the Chrome a search addresses', () => {
  it('is the one the core readied when no port was given', async () => {
    const out = await run();
    expect(out.ensured).toEqual([9223]);
    expect(out.hosts[0]).toBe('127.0.0.1:9223');
  });

  it('is the given port when there is one', async () => {
    const out = await run(9333);
    expect(out.ensured).toEqual([9333]);
    expect(out.hosts[0]).toBe('127.0.0.1:9333');
  });
});
