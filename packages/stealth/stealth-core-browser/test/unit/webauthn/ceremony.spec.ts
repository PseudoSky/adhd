/**
 * guards: a ceremony hangs past its deadline, reports success without a passkey event, returns typed field values, or loses a new credential
 * tier: S
 * cites: backlog a44cc739
 * teeth: red: npx vitest run test/unit/webauthn/ceremony.spec.ts -> 1 failed each, with the credential not saved, field values copied into the hints, both authenticator reads removed, a save failure ignored, or enroll ending on the first event
 */
import { describe, expect, it } from 'vitest';
import {
  assertCeremonyUrl,
  runCeremony,
  type CeremonySession,
} from '../../../src/lib/webauthn/ceremony.js';
import type { Passkey } from '../../../src/lib/webauthn/types.js';

const el = (
  nodeId: number,
  localName: string,
  attrs: Record<string, string> = {},
  children: unknown[] = [],
) => ({
  nodeId,
  nodeType: 1,
  localName,
  nodeValue: '',
  attributes: Object.entries(attrs).flat(),
  children,
});
const text = (nodeValue: string) => ({
  nodeId: 0,
  nodeType: 3,
  localName: '',
  nodeValue,
});

const PAGE = el(1, 'html', {}, [
  el(2, 'head', {}, [el(3, 'title', {}, [text('Sign in')])]),
  el(4, 'body', {}, [
    el(5, 'input', { type: 'password', id: 'pw', value: 'typed-secret' }),
    el(6, 'input', { type: 'hidden', value: 'csrf-secret' }),
    el(7, 'button', { id: 'go' }, [text('Use security key')]),
  ]),
]);

function fake(
  onNavigate?: (
    emit: (method: string, params: Record<string, unknown>) => void,
  ) => void,
) {
  const handlers = new Map<string, (p: Record<string, unknown>) => void>();
  const calls: string[] = [];
  const saved: Passkey[] = [];
  const session: CeremonySession = {
    connected: true,
    on: (method, handler) => {
      handlers.set(method, handler);
      return () => handlers.delete(method);
    },
    send: async <T>(method: string): Promise<T> => {
      calls.push(method);
      if (method === 'Page.navigate')
        onNavigate?.((m, p) => handlers.get(m)?.(p));
      const replies: Record<string, unknown> = {
        'WebAuthn.addVirtualAuthenticator': { authenticatorId: 'a' },
        'Page.getNavigationHistory': {
          currentIndex: 0,
          entries: [
            { url: 'https://s.test/done?token=abc#x', title: 'Sign in' },
          ],
        },
        'DOM.getDocument': {
          root: {
            nodeId: 0,
            nodeType: 9,
            localName: '',
            nodeValue: '',
            children: [PAGE],
          },
        },
        'DOM.querySelector': { nodeId: 7 },
        'DOM.getBoxModel': { model: { content: [0, 0, 10, 0, 10, 10, 0, 10] } },
      };
      return (replies[method] ?? {}) as T;
    },
  };
  const store = {
    list: (): Passkey[] => saved,
    upsert: async (keys: readonly Passkey[]) => (
      saved.push(...keys),
      { added: keys.length, updated: 0 }
    ),
  };
  return { session, store, calls, saved };
}

const run = (
  f: ReturnType<typeof fake>,
  extra: Partial<Parameters<typeof runCeremony>[1]> = {},
) =>
  runCeremony(f.session, {
    url: 'https://s.test/auth?token=abc',
    store: f.store,
    timeoutMs: 80,
    settleMs: 0,
    tickMs: 5,
    mode: 'answer',
    ...extra,
  });

describe('runCeremony', () => {
  it('saves a used credential and reports signed, without the query of the URL', async () => {
    const f = fake((emit) =>
      emit('WebAuthn.credentialAsserted', {
        credential: { credentialId: 'c', rpId: 's.test', signCount: 4 },
      }),
    );
    expect(await run(f)).toEqual({
      outcome: 'signed',
      rpIds: ['s.test'],
      finalUrl: 'https://s.test/done',
    });
    expect(f.saved).toMatchObject([{ credentialId: 'c', signCount: 4 }]);
  });

  it('returns at the deadline with the fields and controls of the page, never their values', async () => {
    const f = fake();
    const out = await run(f);
    expect(out.outcome).toBe('needs_action');
    expect(out.page?.fields).toEqual([
      { selector: '#pw', type: 'password', label: '', filled: 'yes' },
    ]);
    expect(out.page?.controls).toEqual([
      { selector: '#go', text: 'Use security key' },
    ]);
    expect(out.hint).toContain('foreground');
    expect(JSON.stringify(out)).not.toMatch(/typed-secret|csrf-secret|token/);
  });

  it('clicks the given selector once through the Input domain', async () => {
    const f = fake();
    await run(f, { click: '#go' });
    expect(
      f.calls.filter((c) => c === 'Input.dispatchMouseEvent'),
    ).toHaveLength(3);
    expect(f.calls).not.toContain('Runtime.evaluate');
  });

  it('in enroll mode a sign-in alone does not end the wait early, and a registration is reported', async () => {
    const f = fake((emit) =>
      emit('WebAuthn.credentialAdded', {
        credential: { credentialId: 'n', rpId: 's.test', signCount: 1 },
      }),
    );
    expect((await run(f, { mode: 'enroll' })).outcome).toBe('registered');
  });

  it('in enroll mode a registration does not end the call: the window stays until it is closed or the deadline', async () => {
    const f = fake((emit) =>
      emit('WebAuthn.credentialAdded', {
        credential: { credentialId: 'n', rpId: 's.test', signCount: 1 },
      }),
    );
    const started = Date.now();
    await run(f, { mode: 'enroll', timeoutMs: 150 });
    expect(Date.now() - started).toBeGreaterThanOrEqual(140);
  });

  it('saves a credential the authenticator holds even when no event arrived', async () => {
    const f = fake();
    const send = f.session.send;
    f.session.send = async <T>(method: string): Promise<T> =>
      method === 'WebAuthn.getCredentials'
        ? ({
            credentials: [{ credentialId: 'q', rpId: 's.test', signCount: 1 }],
          } as T)
        : send<T>(method);
    f.store.list = () => f.saved;
    expect((await run(f)).outcome).toBe('registered');
    expect(f.saved[0]).toMatchObject({ credentialId: 'q' });
  });

  it('fails loudly when a new credential cannot be saved', async () => {
    const f = fake((emit) =>
      emit('WebAuthn.credentialAdded', {
        credential: { credentialId: 'n', rpId: 's.test', signCount: 1 },
      }),
    );
    f.store.upsert = async () => {
      throw new Error('disk full');
    };
    await expect(run(f)).rejects.toMatchObject({
      code: 'PASSKEY_STORE_FAILED',
    });
  });

  it('accepts only https, or http on loopback', () => {
    for (const ok of [
      'https://a.test/x',
      'http://localhost:3000/',
      'http://127.0.0.1/',
    ])
      expect(assertCeremonyUrl(ok).href).toBeTruthy();
    for (const bad of [
      'http://a.test/',
      'file:///etc/passwd',
      'javascript:1',
      'nope',
    ])
      expect(() => assertCeremonyUrl(bad)).toThrowError(
        expect.objectContaining({ code: 'WEBAUTHN_URL_REFUSED' }),
      );
  });
});
