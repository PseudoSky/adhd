/**
 * guards: the reaper closes Chrome `shutdownGraceMs` after a CLI run exits, although the idle timeout is longer
 * tier: S
 * teeth: red: npx vitest run test/unit/lifecycle/idle-window-reaper.spec.ts -> 4 failed, with the reaper ignoring each
 *        client's idle window
 */
import { describe, expect, it } from 'vitest';
import { createReaperHost } from '../../../src/lib/lifecycle/reaper-host.js';

function host(historyRecent = false) {
  let now = 1_000_000;
  const kills: number[] = [];
  const reaper = createReaperHost({
    port: 9333,
    idleTimeoutMs: 120_000,
    shutdownGraceMs: 30_000,
    now: () => now,
    probeChrome: async () => true,
    countHttpPages: async () => 0,
    historyRecent: () => historyRecent,
    closeAllPageTargets: async () => undefined,
    killProcessGroup: async (pid) => void kills.push(pid),
    killChrome: async () => undefined,
    owner: {
      read: () => ({ pid: 77 }) as never,
      isValid: () => true,
      remove: () => undefined,
    } as never,
  });
  const call = (connectionId: string, method: string, params?: unknown) =>
    reaper.handler({ jsonrpc: '2.0', id: 1, method, params } as never, {
      connectionId,
    } as never);
  /** One CLI run: register, use Chrome, exit. */
  const run = async (id: string, hello: Record<string, unknown> = {}) => {
    await call(id, 'hello', { pid: 1, ...hello });
    await call(id, 'activity');
    await call(id, 'release');
  };
  const reapedAfter = async (ms: number): Promise<boolean> => {
    now += ms;
    await reaper.tick();
    return kills.length > 0;
  };
  return { call, run, reapedAfter, kills };
}

describe('the idle window outlives the process that used Chrome', () => {
  it('closes only once the idle timeout has passed since the last use', async () => {
    const h = host();
    await h.run('a');
    await expect(h.reapedAfter(31_000)).resolves.toBe(false);
    await expect(h.reapedAfter(88_000)).resolves.toBe(false);
    await expect(h.reapedAfter(2_000)).resolves.toBe(true);
  });

  it('honours the longest idle timeout a run asked for', async () => {
    const h = host();
    await h.run('a', { idleTimeoutMs: 600_000 });
    await expect(h.reapedAfter(300_000)).resolves.toBe(false);
    await h.run('b', { idleTimeoutMs: 600_000 });
    await expect(h.reapedAfter(599_000)).resolves.toBe(false);
    await expect(h.reapedAfter(2_000)).resolves.toBe(true);
  });

  it('holds Chrome for a connected client as long as that client asked', async () => {
    const h = host();
    await h.call('mcp', 'hello', { pid: 2, idleTimeoutMs: 600_000 });
    await h.call('mcp', 'activity');
    await expect(h.reapedAfter(300_000)).resolves.toBe(false);
    await expect(h.reapedAfter(301_000)).resolves.toBe(true);
  });

  it('closes a short-timeout run once the reaper grace has passed', async () => {
    const h = host();
    await h.run('a', { idleTimeoutMs: 5_000 });
    await expect(h.reapedAfter(29_000)).resolves.toBe(false);
    await expect(h.reapedAfter(2_000)).resolves.toBe(true);
  });

  it('keeps the history setting of a run after it has exited', async () => {
    const off = host(true);
    await off.run('a', { checkHistory: false });
    await expect(off.reapedAfter(121_000)).resolves.toBe(true);
    const on = host(true);
    await on.run('a', { checkHistory: true });
    await expect(on.reapedAfter(121_000)).resolves.toBe(false);
  });

  it("keeps a host's idle timer from closing a Chrome another run just used", async () => {
    const h = host();
    await h.call('mcp', 'hello', { pid: 2 });
    await h.run('cli');
    await h.call('mcp', 'reapIfIdle', { debounce: true });
    expect(h.kills).toEqual([]);
    await h.call('mcp', 'reapIfIdle');
    expect(h.kills).toEqual([77]);
  });
});
