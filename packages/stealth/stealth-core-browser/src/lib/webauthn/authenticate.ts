/**
 * @adhd/stealth-core-browser: src/lib/webauthn/authenticate.ts
 *
 * The whole flow on a real Chrome: the same port and profile as every other verb, so the sites signed in there stay signed in;
 * one ceremony at a time per port across processes; one foreground tab. A Chrome this call started is closed cleanly
 * afterwards (so cookies are written) unless another web page is open in it. A Chrome that was already running is left alone.
 */
import { join } from 'node:path';
import {
  DEFAULT_CDP_PORT,
  ensureChromeRunning,
  systemProcessProbe,
} from '../cdp/browser.js';
import { CdpSession } from '../cdp/session.js';
import {
  closePageTarget,
  createPageTarget,
  getChromeInfo,
  isChromeReachable,
  listPageTargetsOnly,
} from '../cdp/targets.js';
import { countActiveWebPages } from '../lifecycle/page-tier.js';
import { assertCeremonyUrl, runCeremony } from './ceremony.js';
import { withFileLock } from './lock.js';
import { openPasskeyStore } from './store.js';
import type { CeremonyResult } from './types.js';

const ANSWER_TIMEOUT_MS = 30_000;
const ENROLL_TIMEOUT_MS = 300_000;

export interface AuthenticateOptions {
  url: string;
  visibility?: 'offscreen' | 'foreground';
  click?: string;
  check?: string;
  checkLabel?: string;
  timeoutMs?: number;
  port?: number;
  userDataDir?: string;
  storeDir?: string;
  keyFile?: string;
  browserDisposal?: 'close' | 'keep';
}

async function onBrowser(
  cdpHost: string,
  fn: (browser: CdpSession) => Promise<unknown>,
): Promise<void> {
  const browser = new CdpSession();
  try {
    await browser.connect((await getChromeInfo(cdpHost)).browserWsUrl, 10_000);
    await fn(browser);
  } finally {
    browser.close();
  }
}

/** Only a Chrome this call started, that nothing else has a web page open in, is closed. */
export function shouldCloseBrowser(state: {
  launched: boolean;
  disposal: 'close' | 'keep' | undefined;
  otherPages: number | 'unreachable';
}): boolean {
  return (
    state.launched &&
    state.disposal !== 'keep' &&
    (state.otherPages === 0 || state.otherPages === 'unreachable')
  );
}

/** Our own tab can still be listed just after it is closed; it must not keep the browser open. */
export function withoutOwnTarget<T extends { id: string }>(
  targets: T[],
  own: string | undefined,
): T[] {
  return targets.filter((t) => t.id !== own);
}

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
};

/**
 * Close the browser and wait until it is gone. A Chrome that is still exiting answers its port and holds the profile, so
 * the next call would attach to it or hand its launch over to it.
 */
async function closeBrowser(cdpHost: string, port: number): Promise<void> {
  const pids = systemProcessProbe.listeners(port);
  // Browser.close flushes cookies; the socket may drop before the reply arrives.
  await onBrowser(cdpHost, (browser) => browser.send('Browser.close')).catch(
    () => undefined,
  );
  const deadline = Date.now() + 10_000;
  while (
    Date.now() < deadline &&
    (pids.some(alive) || (await isChromeReachable(cdpHost)))
  )
    await new Promise((r) => setTimeout(r, 100));
}

export async function authenticate(
  options: AuthenticateOptions,
): Promise<CeremonyResult> {
  assertCeremonyUrl(options.url);
  const foreground = options.visibility === 'foreground';
  const timeoutMs =
    options.timeoutMs ?? (foreground ? ENROLL_TIMEOUT_MS : ANSWER_TIMEOUT_MS);
  const store = openPasskeyStore({
    ...(options.storeDir === undefined ? {} : { dir: options.storeDir }),
    ...(options.keyFile === undefined ? {} : { keyFile: options.keyFile }),
  });

  await store.prepare();

  return withFileLock(
    join(store.dir, `auth-${options.port ?? DEFAULT_CDP_PORT}.lock`),
    timeoutMs + 30_000,
    async (lockWaitMs) => {
      // Unset port and profile mean the library defaults, the ones search and launchChrome use.
      const { port: used, pid } = await ensureChromeRunning({
        ...(options.port === undefined ? {} : { port: options.port }),
        ...(options.userDataDir === undefined
          ? {}
          : { profileDir: options.userDataDir }),
        quiet: true,
      });
      const cdpHost = `127.0.0.1:${used}`;
      let ownTarget: string | undefined;
      try {
        // Foreground within its own window: a background tab has no focus. The window itself stays minimized.
        const { targetId, pageWsUrl } = await createPageTarget(cdpHost, {
          foreground: true,
        });
        ownTarget = targetId;
        const page = new CdpSession();
        try {
          await page.connect(pageWsUrl, 10_000);
          if (foreground) {
            await onBrowser(cdpHost, async (browser) => {
              const { windowId } = await browser.send<{ windowId: number }>(
                'Browser.getWindowForTarget',
                { targetId },
              );
              await browser.send('Browser.setWindowBounds', {
                windowId,
                bounds: { windowState: 'normal' },
              });
            });
          }
          const result = await runCeremony(page, {
            url: options.url,
            store,
            timeoutMs,
            mode: foreground ? 'enroll' : 'answer',
            ...(options.click === undefined ? {} : { click: options.click }),
            ...(options.check === undefined ? {} : { check: options.check }),
            ...(options.checkLabel === undefined
              ? {}
              : { checkLabel: options.checkLabel }),
          });
          return { ...result, lockWaitMs };
        } finally {
          page.close();
          await closePageTarget(cdpHost, targetId).catch(() => undefined);
        }
      } finally {
        // Any web page counted here belongs to someone else.
        const otherPages = await countActiveWebPages(async () =>
          withoutOwnTarget(await listPageTargetsOnly(cdpHost), ownTarget),
        );
        if (
          shouldCloseBrowser({
            launched: pid !== null,
            disposal: options.browserDisposal,
            otherPages,
          })
        )
          await closeBrowser(cdpHost, used);
      }
    },
  );
}
