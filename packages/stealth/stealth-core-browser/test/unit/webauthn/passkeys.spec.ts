/**
 * guards: an imported or saved passkey is lost, rolled back, readable from the data file, or a parse error echoes key material
 * tier: S
 * cites: backlog a44cc739
 * teeth: red: npx vitest run test/unit/webauthn/passkeys.spec.ts -> 1 failed each, with the merge taking the incoming sign counter, the JSON parse error quoting the file, or prepare doing nothing
 */
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parsePasskeyFile } from '../../../src/lib/webauthn/import.js';
import { openPasskeyStore } from '../../../src/lib/webauthn/store.js';
import type { Passkey } from '../../../src/lib/webauthn/types.js';

const scratch = (): string =>
  resolve(
    __dirname,
    '../../../../../../tmp/stealth-core-browser',
    randomUUID(),
  );
const pkcs8 = (): Buffer =>
  generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({
    type: 'pkcs8',
    format: 'der',
  }) as Buffer;

const passkey = (signCount: number): Passkey => ({
  credentialId: 'aWQ=',
  rpId: 'example.test',
  privateKey: pkcs8().toString('base64'),
  signCount,
  isResidentCredential: false,
});

describe('passkey store', () => {
  it('encrypts, keeps owner-only modes and never rolls the sign counter back', async () => {
    const dir = scratch();
    const store = openPasskeyStore({ dir });
    expect(await store.upsert([passkey(5)])).toEqual({ added: 1, updated: 0 });
    expect(await store.upsert([passkey(2)])).toEqual({ added: 0, updated: 1 });
    expect(
      openPasskeyStore({ dir })
        .list()
        .map((k) => k.signCount),
    ).toEqual([5]);
    expect(readFileSync(join(dir, 'passkeys.enc'), 'utf8')).not.toContain(
      'example.test',
    );
    expect(statSync(join(dir, 'passkeys.enc')).mode & 0o777).toBe(0o600);
    expect(statSync(join(dir, 'store.key')).mode & 0o777).toBe(0o600);
  });

  it('refuses a store it cannot decrypt instead of treating it as empty', async () => {
    const dir = scratch();
    await openPasskeyStore({ dir }).upsert([passkey(1)]);
    const other = openPasskeyStore({
      dir,
      keyFile: join(scratch(), 'other.key'),
    });
    expect(() => other.list()).toThrowError(
      expect.objectContaining({ code: 'PASSKEY_STORE_FAILED' }),
    );
    await expect(other.upsert([passkey(1)])).rejects.toMatchObject({
      code: 'PASSKEY_STORE_FAILED',
    });
    expect(openPasskeyStore({ dir }).list()).toHaveLength(1);
  });

  it('proves it can save before a site is shown a registration', async () => {
    const dir = scratch();
    await openPasskeyStore({ dir }).prepare();
    expect(openPasskeyStore({ dir }).list()).toEqual([]);
    await expect(
      openPasskeyStore({
        dir,
        keyFile: join(scratch(), 'other.key'),
      }).prepare(),
    ).rejects.toMatchObject({ code: 'PASSKEY_STORE_FAILED' });
  });

  it('keeps every entry when writers overlap', async () => {
    const dir = scratch();
    await Promise.all(
      Array.from({ length: 8 }, (_, i) =>
        openPasskeyStore({ dir }).upsert([
          { ...passkey(0), credentialId: `id-${i}` },
        ]),
      ),
    );
    expect(openPasskeyStore({ dir }).list()).toHaveLength(8);
  });
});

describe('passkey import', () => {
  const key = pkcs8();

  it('reads a Bitwarden export, turning a GUID credential id into its bytes', () => {
    const file = {
      encrypted: false,
      items: [
        {
          login: {
            fido2Credentials: [
              {
                credentialId: '00010203-0405-0607-0809-0a0b0c0d0e0f',
                keyValue: key.toString('base64url'),
                rpId: 'a.test',
                userHandle: 'dXNlcg',
                counter: '7',
                discoverable: 'true',
              },
            ],
          },
        },
        { login: {} },
      ],
    };
    const out = parsePasskeyFile(JSON.stringify(file));
    expect(out.format).toBe('bitwarden');
    expect(out.passkeys).toMatchObject([
      {
        credentialId: Buffer.from([...Array(16).keys()]).toString('base64'),
        privateKey: key.toString('base64'),
        userHandle: 'dXNlcg==',
        signCount: 7,
        isResidentCredential: true,
      },
    ]);
  });

  it('reads a CDP list and a CXF document', () => {
    const cdp = parsePasskeyFile(
      JSON.stringify([
        {
          credentialId: 'aWQ=',
          rpId: 'b.test',
          privateKey: key.toString('base64'),
          signCount: 3,
          isResidentCredential: false,
        },
      ]),
    );
    expect(cdp.passkeys).toMatchObject([{ rpId: 'b.test', signCount: 3 }]);
    const cxf = parsePasskeyFile(
      JSON.stringify({
        accounts: [
          {
            items: [
              {
                credentials: [
                  {
                    type: 'passkey',
                    credentialId: 'aWQ',
                    rpId: 'c.test',
                    userHandle: 'dXNlcg',
                    key: key.toString('base64url'),
                  },
                  { type: 'basic-auth' },
                ],
              },
            ],
          },
        ],
      }),
    );
    expect(cxf.format).toBe('cxf');
    expect(cxf.passkeys).toMatchObject([
      { rpId: 'c.test', isResidentCredential: true },
    ]);
  });

  it('skips a bad key with a reason and refuses encrypted or malformed files without quoting them', () => {
    const bad = parsePasskeyFile(
      JSON.stringify([
        { credentialId: 'aWQ=', rpId: 'd.test', privateKey: 'SECRETSECRET' },
      ]),
    );
    expect(bad.passkeys).toEqual([]);
    expect(bad.skipped).toEqual([
      { rpId: 'd.test', reason: 'the private key is not a PKCS#8 key' },
    ]);
    expect(() => parsePasskeyFile('{"encrypted":true}')).toThrowError(
      expect.objectContaining({ code: 'PASSKEY_IMPORT_FAILED' }),
    );
    let thrown: Error | undefined;
    try {
      parsePasskeyFile('SECRETSECRET{');
    } catch (e) {
      thrown = e as Error;
    }
    expect(thrown?.message).toBeDefined();
    expect(thrown?.message).not.toContain('SECRET');
  });
});
