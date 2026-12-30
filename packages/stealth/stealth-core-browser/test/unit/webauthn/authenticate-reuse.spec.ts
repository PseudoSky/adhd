/**
 * guards: auth quits the Chrome after every call, so each run starts a new app instance
 * tier: S
 * teeth: red: npx vitest run test/unit/webauthn/authenticate-reuse.spec.ts -> 2 failed, with auth closing by default
 *        and launching outside the managed instance
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const chrome = vi.hoisted(() => ({
  up: false,
  launches: 0,
  closes: 0,
  port: 9223,
}));

vi.mock('../../../src/lib/cdp/browser.js', async (orig) => ({
  ...(await orig<typeof import('../../../src/lib/cdp/browser.js')>()),
  selectLaunchPort: async () => ({ port: chrome.port, reachable: chrome.up }),
  systemProcessProbe: {
    listeners: () => [],
    commandLine: () => null,
    groupOf: () => null,
  },
}));
vi.mock('../../../src/lib/managers.js', () => ({
  managerFor: () => {
    let owns = false;
    return {
      ready: async () => {
        if (!chrome.up) {
          chrome.launches++;
          chrome.up = true;
          owns = true;
        }
      },
      get ownsChrome() {
        return owns;
      },
    };
  },
}));
vi.mock('../../../src/lib/cdp/targets.js', () => ({
  isChromeReachable: async () => chrome.up,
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
  runCeremony: async () => ({ outcome: 'signed' }),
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
});

describe('authenticate reuses one Chrome', () => {
  it('leaves the Chrome running so the next call attaches to it', async () => {
    await authenticate({ url: 'https://example.test/a' });
    await authenticate({ url: 'https://example.test/b' });
    expect(chrome.launches).toBe(1);
    expect(chrome.closes).toBe(0);
  });

  it('closes a Chrome it started only when asked to', async () => {
    await authenticate({
      url: 'https://example.test/a',
      browserDisposal: 'close',
    });
    expect(chrome.closes).toBe(1);
  });

  it('never closes a Chrome that was already running', async () => {
    chrome.up = true;
    await authenticate({
      url: 'https://example.test/a',
      browserDisposal: 'close',
    });
    expect(chrome.closes).toBe(0);
  });
});
