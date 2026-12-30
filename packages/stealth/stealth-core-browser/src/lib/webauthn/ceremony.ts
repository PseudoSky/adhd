/**
 * @adhd/stealth-core-browser: src/lib/webauthn/ceremony.ts
 *
 * One WebAuthn ceremony on one connected page session: attach a virtual CTAP2 authenticator holding the stored
 * passkeys, open the URL, and wait, bounded, for the page to ask for a key. The authenticator lives only as long as
 * this session, so the session stays on one tab for the whole call. Every new or used credential is saved as it happens.
 */
import { StealthCoreBrowserError } from '../../errors.js';
import {
  clickSelector,
  ensureChecked,
  readPageHints,
  type CdpSender,
} from './page.js';
import type { PasskeyStore } from './store.js';
import type { CeremonyResult, CheckboxOutcome, Passkey } from './types.js';

export interface CeremonySession extends CdpSender {
  readonly connected: boolean;
  on(
    method: string,
    handler: (params: Record<string, unknown>) => void,
  ): () => void;
}

export interface CeremonyOptions {
  url: string;
  store: Pick<PasskeyStore, 'list' | 'upsert'>;
  timeoutMs: number;
  /** `enroll`: a person drives the window, so the call ends only when they close it (or at the deadline): a site may have steps left after the key is created. */
  mode: 'answer' | 'enroll';
  /** Selector to click once, for a page that asks for the key only after a button press. */
  click?: string;
  /** Selector of a checkbox to tick, if the page has it, before the click. An already ticked box is left alone. */
  check?: string;
  /** Text in that checkbox's label, used when `check` is absent or matches nothing. */
  checkLabel?: string;
  /** How long after the last WebAuthn event the page is left to finish. */
  settleMs?: number;
  /** Poll interval. */
  tickMs?: number;
}

/** `https`, or `http` on loopback: the only origins a browser runs WebAuthn on. */
export function assertCeremonyUrl(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw StealthCoreBrowserError.of(
      'WEBAUTHN_URL_REFUSED',
      'the url is not an absolute URL',
    );
  }
  const loopback =
    url.hostname === 'localhost' ||
    url.hostname.endsWith('.localhost') ||
    url.hostname === '127.0.0.1' ||
    url.hostname === '[::1]';
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) {
    throw StealthCoreBrowserError.of(
      'WEBAUTHN_URL_REFUSED',
      `only https, or http on loopback, is accepted (got ${url.protocol}//${url.hostname})`,
    );
  }
  return url;
}

/** Without query or fragment: an authentication link often carries a one-time token there. */
export function withoutQuery(raw: string): string {
  try {
    const url = new URL(raw);
    return `${url.origin}${url.pathname}`;
  } catch {
    return '';
  }
}

async function currentUrl(cdp: CdpSender): Promise<string> {
  const h = await cdp.send<{
    entries: Array<{ url: string }>;
    currentIndex: number;
  }>('Page.getNavigationHistory');
  return h.entries[h.currentIndex]?.url ?? '';
}

export async function runCeremony(
  session: CeremonySession,
  options: CeremonyOptions,
): Promise<CeremonyResult> {
  const url = assertCeremonyUrl(options.url);
  const settleMs = options.settleMs ?? 2000;
  const tickMs = options.tickMs ?? 250;
  const registered = new Set<string>();
  const signed = new Set<string>();
  const saves: Array<Promise<unknown>> = [];
  let lastEvent = 0;

  await session.send('Page.enable');
  await session.send('DOM.enable');
  // WebAuthn refuses a page without focus; the window stays where it is.
  await session.send('Emulation.setFocusEmulationEnabled', { enabled: true });
  await session.send('WebAuthn.enable', { enableUI: false });
  const { authenticatorId } = await session.send<{ authenticatorId: string }>(
    'WebAuthn.addVirtualAuthenticator',
    {
      options: {
        protocol: 'ctap2',
        ctap2Version: 'ctap2_1',
        transport: 'internal',
        hasResidentKey: true,
        hasUserVerification: true,
        isUserVerified: true,
        automaticPresenceSimulation: true,
      },
    },
  );

  let unloadable = 0;
  // Sign counter of every credential already in the store, by id: anything else the authenticator holds is new.
  const known = new Map<string, number>();
  for (const credential of options.store.list()) {
    try {
      await session.send('WebAuthn.addCredential', {
        authenticatorId,
        credential,
      });
      known.set(credential.credentialId, credential.signCount);
    } catch {
      unloadable++;
    }
  }

  const saveErrors: unknown[] = [];
  const created = new Set<string>();
  const keep = (into: Set<string>, found: Passkey): void => {
    // An event may omit the rpId of a non-discoverable credential.
    const credential = { ...found, rpId: found.rpId ?? url.hostname };
    lastEvent = Date.now();
    into.add(credential.rpId);
    known.set(credential.credentialId, credential.signCount);
    if (into === registered) created.add(credential.credentialId);
    saves.push(
      options.store
        .upsert([credential])
        .catch((e: unknown) => saveErrors.push(e)),
    );
  };
  const record = (into: Set<string>) => (params: Record<string, unknown>) => {
    const credential = params['credential'] as Passkey | undefined;
    if (credential) keep(into, credential);
  };
  // The events are the fast path; reading the authenticator catches a credential whose event never arrived.
  const sweep = async (): Promise<void> => {
    const held = await session.send<{ credentials?: Passkey[] }>(
      'WebAuthn.getCredentials',
      { authenticatorId },
    );
    for (const credential of held.credentials ?? []) {
      const before = known.get(credential.credentialId);
      if (before === undefined) keep(registered, credential);
      else if (credential.signCount > before) keep(signed, credential);
    }
  };
  const unsubscribe = [
    session.on('WebAuthn.credentialAdded', record(registered)),
    session.on('WebAuthn.credentialAsserted', record(signed)),
  ];

  try {
    const nav = await session.send<{ errorText?: string }>('Page.navigate', {
      url: url.href,
    });
    if (nav.errorText)
      throw StealthCoreBrowserError.of(
        'NAVIGATION_FAILED',
        `${withoutQuery(url.href)}: ${nav.errorText}`,
      );

    const deadline = Date.now() + options.timeoutMs;
    let clickPending = options.click !== undefined;
    let clickProblem: string | undefined;
    let finalUrl = url.href;
    const box = {
      ...(options.check ? { selector: options.check } : {}),
      ...(options.checkLabel ? { label: options.checkLabel } : {}),
    };
    const wantsBox = Object.keys(box).length > 0;
    let checkbox: CheckboxOutcome | undefined;
    const tick = async (): Promise<void> => {
      // Its own failure handling: a checkbox must never keep the button from being pressed.
      const now = await ensureChecked(session, box).catch(
        (): CheckboxOutcome => 'failed',
      );
      // A later look that finds it ticked, or finds the page gone, does not undo the record of having ticked it.
      const keepEarlier =
        checkbox !== undefined &&
        (now === 'not_found' ||
          (checkbox === 'checked' && now === 'already_checked'));
      if (!keepEarlier) checkbox = now;
    };
    while (session.connected && Date.now() < deadline) {
      const done =
        options.mode === 'answer' && registered.size + signed.size > 0;
      if (done && Date.now() - lastEvent >= settleMs) break;
      try {
        await sweep();
        finalUrl = (await currentUrl(session)) || finalUrl;
        if (lastEvent === 0 && (clickPending || options.click === undefined)) {
          if (wantsBox) await tick();
          if (clickPending && (await clickSelector(session, options.click!)))
            clickPending = false;
        }
      } catch (e) {
        // A navigation replaces the document under a query; an invalid selector fails the same way every time.
        clickProblem = e instanceof Error ? e.message : String(e);
      }
      await new Promise((r) => setTimeout(r, tickMs));
    }
    if (session.connected) await sweep().catch(() => undefined);
    await Promise.all(saves);
    const stored = new Set(options.store.list().map((k) => k.credentialId));
    if (saveErrors.length > 0 || [...created].some((id) => !stored.has(id))) {
      throw StealthCoreBrowserError.of(
        'PASSKEY_STORE_FAILED',
        'a passkey was used or registered but could not be saved; remove it from the site and register again',
        { cause: saveErrors[0] },
      );
    }
    // Read once more: the page may have redirected since the last poll.
    if (session.connected)
      finalUrl = (await currentUrl(session).catch(() => '')) || finalUrl;

    const rpIds = [...new Set([...registered, ...signed])];
    const base = {
      rpIds,
      finalUrl: withoutQuery(finalUrl),
      ...(wantsBox ? { checkbox: checkbox ?? 'not_found' } : {}),
    };
    if (registered.size > 0) {
      return {
        ...base,
        outcome: 'registered',
        hint: 'The new passkey is saved here. Check that the site lists it in its security settings; this tool cannot see whether the site kept it.',
      };
    }
    if (signed.size > 0) {
      return {
        ...base,
        outcome: 'signed',
        ...(options.mode === 'enroll'
          ? {
              hint: 'A stored passkey was used. No new passkey was registered.',
            }
          : {}),
      };
    }
    if (!session.connected)
      return {
        ...base,
        outcome: 'closed',
        hint: 'The page or browser closed before any passkey was used.',
      };

    const page = await readPageHints(session, base.finalUrl);
    const hints = [
      'The page did not use a passkey in time.',
      page.fields.some((f) => f.type === 'password')
        ? 'It shows a password field, so sign in once with visibility "foreground".'
        : '',
      clickPending
        ? `Nothing matched the click selector${clickProblem ? ` (${clickProblem})` : ''}.`
        : '',
      page.controls.length > 0
        ? 'If a button starts the passkey prompt, pass its selector as click.'
        : '',
      unloadable > 0
        ? `${unloadable} stored passkey(s) could not be loaded.`
        : '',
    ];
    return {
      ...base,
      outcome: 'needs_action',
      page,
      hint: hints.filter(Boolean).join(' '),
    };
  } finally {
    for (const off of unsubscribe) off();
  }
}
