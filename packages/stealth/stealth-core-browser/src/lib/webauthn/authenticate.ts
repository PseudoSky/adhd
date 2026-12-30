/**
 * @adhd/stealth-core-browser: src/lib/webauthn/authenticate.ts
 *
 * The whole flow on a real Chrome: the same managed instance, port and profile as every other verb, so the sites signed in
 * there stay signed in; one ceremony at a time across processes; one foreground tab. It never closes Chrome itself: the
 * idle timeout runs from the end of the call. `browserDisposal: 'close'` also asks for the Chrome this call started to be
 * closed now, on the terms of any soft shutdown (no other session, web page or recent visit using it).
 */
import { join } from 'node:path';
import { CdpSession } from '../cdp/session.js';
import {
  closePageTarget,
  createPageTarget,
  getChromeInfo,
  listPageTargetsOnly,
} from '../cdp/targets.js';
import { noteManagerActivity, shutdownIdleAt } from '../managers.js';
import { readyManagedChrome } from '../ready-chrome.js';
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
    join(store.dir, 'auth.lock'),
    timeoutMs + 30_000,
    async (lockWaitMs) => {
      // Unset port and profile mean the configured ones, as for search and launchChrome.
      const { port: used, launched } = await readyManagedChrome({
        ...(options.port === undefined ? {} : { port: options.port }),
        ...(options.userDataDir === undefined
          ? {}
          : { userDataDir: options.userDataDir }),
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
        // The idle window starts when the ceremony ends, however it ended. Closing is the manager's and the reaper's.
        noteManagerActivity('127.0.0.1', used);
        if (launched && options.browserDisposal === 'close')
          await shutdownIdleAt('127.0.0.1', used);
      }
    },
  );
}
