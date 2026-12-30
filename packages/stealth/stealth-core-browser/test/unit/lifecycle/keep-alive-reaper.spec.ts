/**
 * guards: a --keep-alive run's Chrome is reaped a grace period after the process exits
 * tier: S
 * teeth: red: npx vitest run test/unit/lifecycle/keep-alive-reaper.spec.ts -> 1 failed, with the reaper ticking
 *        regardless of the last client's keepAlive
 */
import { describe, expect, it } from 'vitest';
import { createReaperHost } from '../../../src/lib/lifecycle/reaper-host.js';

function host() {
  let now = 0;
  const chrome = { up: true };
  const kills: number[] = [];
  const reaper = createReaperHost({
    port: 9333,
    idleTimeoutMs: 1_000,
    shutdownGraceMs: 500,
    now: () => now,
    probeChrome: async () => chrome.up,
    countHttpPages: async () => 0,
    historyRecent: () => false,
    closeAllPageTargets: async () => undefined,
    killProcessGroup: async (pid) => void kills.push(pid),
    killChrome: async () => undefined,
    owner: {
      read: () => ({ pid: 77 }) as never,
      isValid: () => true,
      remove: () => undefined,
    } as never,
  });
  const call = (method: string, params?: unknown) =>
    reaper.handler({ jsonrpc: '2.0', id: 1, method, params } as never, {
      connectionId: 'c1',
    } as never);
  return {
    reaper,
    chrome,
    kills,
    call,
    pass: (ms: number) => {
      now += ms;
    },
  };
}

describe('keep-alive reaches the reaper', () => {
  it('never reaps on its own after a keep-alive client leaves', async () => {
    const h = host();
    await h.call('hello', { pid: 1, keepAlive: true });
    await h.call('release');
    h.pass(60_000);
    await expect(h.reaper.tick()).resolves.toMatchObject({ reaped: false });
    expect(h.kills).toEqual([]);
  });

  it('still notices a kept Chrome that was quit, so the reaper can retire', async () => {
    const h = host();
    await h.call('hello', { pid: 1, keepAlive: true });
    await h.reaper.tick();
    expect(h.reaper.chromeReachable()).toBe(true);
    h.chrome.up = false;
    await h.reaper.tick();
    expect(h.reaper.chromeReachable()).toBe(false);
  });

  it('still closes it on an explicit request', async () => {
    const h = host();
    await h.call('hello', { pid: 1, keepAlive: true });
    h.pass(60_000);
    await h.call('reapIfIdle');
    expect(h.kills).toEqual([77]);
  });

  it('reaps again once a later client asks for idle shutdown', async () => {
    const h = host();
    await h.call('hello', { pid: 1, keepAlive: true });
    await h.call('hello', { pid: 2, keepAlive: false });
    await h.call('release');
    h.pass(60_000);
    await h.reaper.tick();
    expect(h.kills).toEqual([77]);
  });
});
