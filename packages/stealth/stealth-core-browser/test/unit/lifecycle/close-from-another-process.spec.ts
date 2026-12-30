/**
 * guards: `shutdownChrome` in a fresh process closes nothing, so a Chrome left running can never be closed by the tool
 * tier: S
 * teeth: red: npx vitest run test/unit/lifecycle/close-from-another-process.spec.ts -> 2 failed, with shutdownIdleAt
 *        acting only on managers this process already holds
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
  openPage,
  PORT,
  resetSp,
  resetWorld,
  world,
} from '../../helpers/lifecycle/manager-world.js';
import { client, makeHub } from '../../helpers/lifecycle/manager-clients.js';
import { ChromeManager } from '../../../src/lib/chrome-manager.js';
import { shutdownIdleAt } from '../../../src/lib/managers.js';

beforeEach(() => {
  vi.useFakeTimers();
  resetWorld();
  resetSp();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/** An earlier process launched Chrome, kept it, and exited. */
async function leftRunning() {
  const hub = makeHub();
  const first = client(hub, 11, { keepAlive: true });
  await first.manager.ready();
  await first.manager.release();
  return hub;
}

describe('closing a Chrome an earlier process left running', () => {
  it('closes it when nothing uses it', async () => {
    const hub = await leftRunning();
    await client(hub, 22).manager.closeIfIdle();
    expect(world.chromeUp).toBe(false);
  });

  it('leaves it when a web page is open', async () => {
    const hub = await leftRunning();
    openPage('https://example.test/');
    await client(hub, 22).manager.closeIfIdle();
    expect(world.chromeUp).toBe(true);
  });

  it('leaves it when another client is using it', async () => {
    const hub = await leftRunning();
    await client(hub, 33).manager.ready();
    await client(hub, 22).manager.closeIfIdle();
    expect(world.chromeUp).toBe(true);
  });

  it('is what shutdownIdleAt does in a process that holds no manager', async () => {
    const asked = vi
      .spyOn(ChromeManager.prototype, 'closeIfIdle')
      .mockResolvedValue(undefined);
    await shutdownIdleAt('127.0.0.1', PORT);
    expect(asked).toHaveBeenCalledTimes(1);
  });

  it('never reaches for a Chrome on another machine', async () => {
    const asked = vi
      .spyOn(ChromeManager.prototype, 'closeIfIdle')
      .mockResolvedValue(undefined);
    await shutdownIdleAt('10.0.0.5', PORT);
    expect(asked).not.toHaveBeenCalled();
  });
});
