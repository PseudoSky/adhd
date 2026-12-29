/**
 * guards: a PORT_HELD_BY_OTHER_PROCESS refusal was counted as a failed launch, so three refusals would open the
 * launch circuit breaker and lock out every launch for 30 s, though no launch was ever attempted.
 * Tier: S. Chrome is the simulated lifecycle world (no process); the breaker is the real one.
 * Gap statement: not applicable (tier S).
 * Cites: backlog c9bb7536 · "a port held by another process is refused with PORT_HELD_BY_OTHER_PROCESS, not treated as
 * a failed launch" (the refusal does not feed the breaker).
 * Red run: with the PORT_HELD_BY_OTHER_PROCESS rethrow removed from ChromeManager.ready, the first test fails on
 * `breaker.open` being true after three refusals.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('node:fs', async () =>
  (await import('../../helpers/lifecycle/manager-world.js')).fsModule(),
);
vi.mock('../../../src/lib/cdp/browser.js', async () =>
  (await import('../../helpers/lifecycle/manager-world.js')).browserModule(
    vi.fn,
  ),
);
vi.mock('../../../src/lib/cdp/targets.js', async () =>
  (await import('../../helpers/lifecycle/manager-world.js')).targetsModule(
    vi.fn,
  ),
);
vi.mock('@adhd/sox-service-proxy', async (orig) =>
  (await import('../../helpers/lifecycle/manager-world.js')).spModule(
    await orig<Record<string, unknown>>(),
  ),
);

import {
  resetSp,
  resetWorld,
  world,
} from '../../helpers/lifecycle/manager-world.js';
import { client, makeHub } from '../../helpers/lifecycle/manager-clients.js';

beforeEach(() => {
  vi.useFakeTimers();
  resetWorld();
  resetSp();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('backlog c9bb7536 · a held-port refusal is not a failed launch', () => {
  it('three PORT_HELD_BY_OTHER_PROCESS refusals reject each ready() and leave the launch breaker closed', async () => {
    world.launch = 'port-held';
    const { manager } = client(makeHub(), 11);
    for (let i = 0; i < 3; i++) {
      await expect(manager.ready()).rejects.toMatchObject({
        code: 'PORT_HELD_BY_OTHER_PROCESS',
      });
    }
    expect((await manager.status()).breaker.open).toBe(false);
  });

  it('positive control: three ordinary launch failures do open the breaker, so the first test can see the breaker move', async () => {
    world.launch = 'unreachable';
    const { manager } = client(makeHub(), 11);
    for (let i = 0; i < 3; i++) {
      await expect(manager.ready()).rejects.toThrow();
    }
    expect((await manager.status()).breaker.open).toBe(true);
  });
});
