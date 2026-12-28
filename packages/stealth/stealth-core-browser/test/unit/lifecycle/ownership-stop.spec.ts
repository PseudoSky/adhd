/**
 * guards: a ChromeManager stops a Chrome this process did not launch when it shuts down (backlog cd56e9cd).
 * Tier: S. Chrome is the simulated lifecycle world; the ChromeManager under test is real. Its two cases are a Chrome
 * this process attached to (must survive) and a Chrome this process launched (must still be stopped), so the owned
 * gate cannot pass by refusing to stop anything.
 * Gap statement: not applicable (tier S).
 * Cites: backlog cd56e9cd · brief item 4 "stop Chrome only when this process spawned it (owned === true)".
 * Red run: with the `if (!this.owned)` early return removed from ChromeManager.shutdown, the attached case fails on
 * `expect(world.chromeUp).toBe(true)` (the Chrome it did not launch is killed).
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
  PORT,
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

describe('backlog cd56e9cd · shutdown stops only the Chrome this process launched', () => {
  it('a manager that attached to a Chrome it did not launch leaves that Chrome running on shutdown', async () => {
    world.chromeUp = true;
    const { manager } = client(makeHub(), 11);
    await manager.ready();
    expect((await manager.status()).owned).toBe(false);

    await manager.shutdown();

    expect(world.events.some((e) => e.startsWith('kill:'))).toBe(false);
    expect(world.chromeUp).toBe(true);
  });

  it('positive control: a manager that launched the Chrome still stops it on shutdown', async () => {
    world.chromeUp = false;
    const { manager } = client(makeHub(), 11);
    await manager.ready();
    expect((await manager.status()).owned).toBe(true);

    await manager.shutdown();

    expect(world.events).toContain(`kill:${PORT}`);
    expect(world.chromeUp).toBe(false);
  });
});
