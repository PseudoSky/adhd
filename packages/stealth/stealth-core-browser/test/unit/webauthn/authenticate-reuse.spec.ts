/**
 * guards: auth quits the Chrome itself, bypassing the idle debounce, so the next run starts a new app instance
 * tier: S
 * teeth: red: npx vitest run test/unit/webauthn/authenticate-reuse.spec.ts -> 3 failed, with auth closing Chrome itself
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const chrome = vi.hoisted(() => ({
  up: false,
  launches: 0,
  closes: 0,
  port: 9223,
  calls: [] as string[],
  fail: false,
}));

vi.mock('../../../src/lib/managers.js', () => ({
  noteManagerActivity: (_host: string, port: number) =>
    chrome.calls.push(`activity ${port}`),
  shutdownIdleAt: async (_host: string, port: number) => {
    chrome.calls.push(`soft shutdown ${port}`);
  },
}));

vi.mock('../../../src/lib/ready-chrome.js', () => ({
  readyManagedChrome: async () => {
    const launched = !chrome.up;
    if (launched) {
      chrome.launches++;
      chrome.up = true;
    }
    return { port: chrome.port, launched };
  },
}));
vi.mock('../../../src/lib/cdp/targets.js', () => ({
  createPageTarget: async () => ({ targetId: 't', pageWsUrl: 'ws://page' }),
  closePageTarget: async () => undefined,
  getChromeInfo: async () => ({ browserWsUrl: 'ws://browser' }),
  listPageTargetsOnly: async () => [],
}));
vi.mock('../../../src/lib/cdp/session.js', () => ({
  CdpSession: class {
    connect = vi.fn(async () => undefined);
    async send(method: string) {
      if (method === 'Browser.close') {
        chrome.closes++;
        chrome.up = false;
      }
      return {};
    }
    close = vi.fn();
  },
}));
vi.mock('../../../src/lib/webauthn/ceremony.js', () => ({
  assertCeremonyUrl: () => undefined,
  runCeremony: async () => {
    chrome.calls.push('ceremony');
    if (chrome.fail) throw new Error('ceremony failed');
    return { outcome: 'signed' };
  },
}));
vi.mock('../../../src/lib/webauthn/store.js', () => ({
  openPasskeyStore: () => ({ dir: '/unused', prepare: async () => undefined }),
}));
vi.mock('../../../src/lib/webauthn/lock.js', () => ({
  withFileLock: async (_f: string, _w: number, fn: () => unknown) => fn(),
}));

import { authenticate } from '../../../src/lib/webauthn/authenticate.js';

beforeEach(() => {
  chrome.up = false;
  chrome.launches = 0;
  chrome.closes = 0;
  chrome.calls = [];
  chrome.fail = false;
});

describe('authenticate reuses one Chrome', () => {
  const url = 'https://example.test/a';

  it('leaves closing to the idle window, which starts when the ceremony ends', async () => {
    await authenticate({ url });
    await authenticate({ url });
    expect(chrome.launches).toBe(1);
    expect(chrome.closes).toBe(0);
    expect(chrome.calls).toEqual([
      'ceremony',
      'activity 9223',
      'ceremony',
      'activity 9223',
    ]);
  });

  it('starts the idle window after a failed ceremony too', async () => {
    chrome.fail = true;
    await expect(authenticate({ url })).rejects.toThrow('ceremony failed');
    expect(chrome.calls).toEqual(['ceremony', 'activity 9223']);
  });

  it("routes 'close' through the soft shutdown, never a direct Browser.close", async () => {
    await authenticate({ url, browserDisposal: 'close' });
    expect(chrome.calls).toEqual([
      'ceremony',
      'activity 9223',
      'soft shutdown 9223',
    ]);
    expect(chrome.closes).toBe(0);
  });

  it('never asks to close a Chrome that was already running', async () => {
    chrome.up = true;
    await authenticate({ url, browserDisposal: 'close' });
    expect(chrome.calls).toEqual(['ceremony', 'activity 9223']);
  });
});
