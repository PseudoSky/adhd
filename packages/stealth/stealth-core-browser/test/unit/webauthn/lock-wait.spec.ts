/**
 * guards: a call that queued behind another authentication cannot tell that wait from its own ceremony
 * tier: S (the lock and the store are real files in a scratch directory; the browser is mocked)
 * cites: backlog a44cc739
 * teeth: red: lock.ts passing `fn(0)` instead of the measured wait; npx vitest run test/unit/webauthn/lock-wait.spec.ts
 *   -> 1 failed, 1 passed
 */
import { randomUUID } from 'node:crypto';
import { mkdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { authenticate } from '../../../src/lib/webauthn/authenticate.js';

vi.mock('../../../src/lib/cdp/browser.js', () => ({
  DEFAULT_CDP_PORT: 9222,
  ensureChromeRunning: async () => ({ port: 1, pid: null }),
  selectLaunchPort: async () => ({ port: 1, reachable: true }),
  systemProcessProbe: { listeners: () => [] },
}));
vi.mock('../../../src/lib/managers.js', () => ({
  managerFor: () => ({ ready: async () => undefined, ownsChrome: false }),
  noteManagerActivity: () => undefined,
  shutdownIdleAt: async () => undefined,
}));
vi.mock('../../../src/lib/cdp/session.js', () => ({
  CdpSession: class {
    connect = async () => undefined;
    close = () => undefined;
  },
}));
vi.mock('../../../src/lib/cdp/targets.js', () => ({
  createPageTarget: async () => ({ targetId: 't', pageWsUrl: 'ws://x' }),
  closePageTarget: async () => undefined,
  getChromeInfo: async () => ({ browserWsUrl: 'ws://x' }),
  isChromeReachable: async () => false,
  listPageTargetsOnly: async () => [],
}));
vi.mock('../../../src/lib/webauthn/ceremony.js', () => ({
  assertCeremonyUrl: () => undefined,
  runCeremony: async () => ({ outcome: 'signed', rpIds: [], finalUrl: '' }),
}));

const scratch = (): string => {
  const dir = resolve(
    __dirname,
    '../../../../../../tmp/stealth-core-browser',
    randomUUID(),
  );
  mkdirSync(dir, { recursive: true });
  return dir;
};

describe('authenticate', () => {
  it('reports how long it waited for another authentication to finish', async () => {
    const storeDir = scratch();
    const lock = join(storeDir, 'auth.lock');
    // Held by a live process: this one.
    writeFileSync(lock, String(process.pid));
    setTimeout(() => unlinkSync(lock), 300);
    const out = await authenticate({
      url: 'https://a.test',
      port: 1,
      storeDir,
    });
    expect(out.outcome).toBe('signed');
    expect(out.lockWaitMs).toBeGreaterThanOrEqual(250);
  });

  it('reports next to nothing when nobody else holds the lock', async () => {
    const out = await authenticate({
      url: 'https://a.test',
      port: 1,
      storeDir: scratch(),
    });
    expect(out.lockWaitMs).toBeLessThan(250);
  });
});
