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

/** A page with one checkbox next to the button, whose live `:checked` state the fake keeps apart from the markup. */
function checkboxFake(opts: {
  checked?: boolean;
  present?: boolean;
  disabled?: boolean;
  /** Which node a press toggles: the input itself (3x3 box), or only its label. */
  toggles?: 'input' | 'label' | 'none';
  boxless?: boolean;
  labelText?: string;
  attrs?: Record<string, string>;
}) {
  const state = { checked: opts.checked ?? false, presses: [] as string[] };
  const box = el(11, 'input', {
    type: 'checkbox',
    id: 'optin',
    ...(opts.disabled ? { disabled: '' } : {}),
    ...opts.attrs,
  });
  const label = el(12, 'label', { for: 'optin' }, [
    text(opts.labelText ?? 'Do not challenge again for 5 minutes'),
  ]);
  const page = el(1, 'html', {}, [
    el(4, 'body', {}, [
      ...(opts.present === false ? [] : [box, label]),
      el(7, 'button', { id: 'go' }, [text('Use security key')]),
    ]),
  ]);
  const f = fake();
  const base = f.session.send;
  let under = 0;
  const xOf: Record<number, number> = { 7: 100, 11: 200, 12: 300 };
  const hits: Record<number, string> = { 200: 'input', 300: 'label' };
  f.session.send = async <T>(
    method: string,
    params: Record<string, unknown> = {},
  ): Promise<T> => {
    const selector = params['selector'] as string | undefined;
    const reply = async (value: unknown): Promise<T> => {
      await base(method, params);
      return value as T;
    };
    if (method === 'DOM.getDocument')
      return reply({
        root: {
          nodeId: 100,
          nodeType: 9,
          localName: '',
          nodeValue: '',
          children: [page],
        },
      });
    if (method === 'DOM.querySelector') {
      if (selector === '!!') throw new Error('invalid selector');
      if (selector === '#go') return reply({ nodeId: 7 });
      return reply({
        nodeId: selector === '#optin' && opts.present !== false ? 11 : 0,
      });
    }
    if (method === 'DOM.querySelectorAll')
      return reply({ nodeIds: state.checked ? [11] : [] });
    if (method === 'DOM.getBoxModel') {
      under = params['nodeId'] as number;
      if (under === 11 && opts.boxless) throw new Error('no box');
      const x = xOf[under] ?? 0;
      return reply({
        model: {
          content: [x - 5, 0, x + 5, 0, x + 5, 10, x - 5, 10],
        },
      });
    }
    if (
      method === 'Input.dispatchMouseEvent' &&
      params['type'] === 'mousePressed'
    ) {
      const hit = hits[params['x'] as number] ?? 'button';
      state.presses.push(hit);
      if (hit === (opts.toggles ?? 'input')) state.checked = !state.checked;
    }
    return base<T>(method, params);
  };
  return { ...f, state };
}

describe('runCeremony: ticking a checkbox before the click', () => {
  const wanted = { click: '#go', check: '#optin', timeoutMs: 40 };

  it('ticks an unchecked box, then clicks the button', async () => {
    const f = checkboxFake({});
    const out = await run(f, wanted);
    expect(f.state.presses).toEqual(['input', 'button']);
    expect(f.state.checked).toBe(true);
    expect(out.checkbox).toBe('checked');
    expect(f.calls).not.toContain('Runtime.evaluate');
  });

  it('never presses a box that is already checked, though the markup does not say so', async () => {
    const f = checkboxFake({ checked: true });
    const out = await run(f, wanted);
    expect(f.state.presses).toEqual(['button']);
    expect(f.state.checked).toBe(true);
    expect(out.checkbox).toBe('already_checked');
  });

  it('clicks the button as before when there is no such box', async () => {
    const f = checkboxFake({ present: false });
    const out = await run(f, { ...wanted, checkLabel: 'do not challenge' });
    expect(f.state.presses).toEqual(['button']);
    expect(out.checkbox).toBe('not_found');
  });

  it('finds the box by its label text when the selector matches nothing', async () => {
    const f = checkboxFake({});
    const out = await run(f, {
      ...wanted,
      check: '#renamed',
      checkLabel: 'DO NOT  challenge',
    });
    expect(f.state.presses).toEqual(['input', 'button']);
    expect(out.checkbox).toBe('checked');
  });

  it('leaves a box whose label says something else', async () => {
    const f = checkboxFake({ labelText: 'Send me marketing mail' });
    await run(f, { click: '#go', checkLabel: 'do not challenge' });
    expect(f.state.presses).toEqual(['button']);
  });

  it('presses the label of a box that has no box model of its own', async () => {
    const f = checkboxFake({ boxless: true, toggles: 'label' });
    const out = await run(f, wanted);
    expect(f.state.presses).toEqual(['label', 'button']);
    expect(out.checkbox).toBe('checked');
  });

  it('still clicks the button when the box cannot be ticked, and says so', async () => {
    for (const opts of [{ disabled: true }, { toggles: 'none' as const }]) {
      const f = checkboxFake(opts);
      const out = await run(f, { ...wanted, timeoutMs: 1500 });
      expect(f.state.presses[f.state.presses.length - 1]).toBe('button');
      expect(f.state.checked).toBe(false);
      expect(out.checkbox).toBe('failed');
    }
  });

  it('still clicks the button when the check selector is invalid', async () => {
    const f = checkboxFake({});
    const out = await run(f, { ...wanted, check: '!!' });
    expect(f.state.presses).toEqual(['button']);
    expect(out.checkbox).toBe('failed');
  });

  it('ticks the box of a page that asks for the key without a click', async () => {
    const f = checkboxFake({});
    await run(f, { check: '#optin', timeoutMs: 40 });
    expect(f.state.presses).toEqual(['input']);
  });

  it('asks the page nothing more when no check is wanted', async () => {
    const f = checkboxFake({});
    const out = await run(f, { click: '#go', timeoutMs: 40 });
    expect(f.calls).not.toContain('DOM.querySelectorAll');
    expect(f.state.presses).toEqual(['button']);
    expect(out).not.toHaveProperty('checkbox');
  });
});
