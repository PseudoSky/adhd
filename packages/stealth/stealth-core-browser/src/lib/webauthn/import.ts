/**
 * @adhd/stealth-core-browser: src/lib/webauthn/import.ts
 *
 * Read passkeys out of an UNENCRYPTED export. Three shapes are understood: the CDP credential list (also what this
 * package's own tools produce), a Bitwarden JSON export, and the FIDO Credential Exchange Format (CXF).
 * No error or skip reason ever contains key material.
 */
import { createPrivateKey } from 'node:crypto';
import { StealthCoreBrowserError } from '../../errors.js';
import type { Passkey } from './types.js';

export type PasskeyFileFormat = 'cdp' | 'bitwarden' | 'cxf';

export interface ParsedPasskeys {
  format: PasskeyFileFormat;
  passkeys: Passkey[];
  skipped: Array<{ rpId: string; reason: string }>;
}

type Json = Record<string, unknown>;

const isObject = (v: unknown): v is Json =>
  typeof v === 'object' && v !== null && !Array.isArray(v);
const list = (v: unknown): Json[] =>
  Array.isArray(v) ? v.filter(isObject) : [];
const str = (v: unknown): string | undefined =>
  typeof v === 'string' && v !== '' ? v : undefined;

/** Standard base64 of a base64 or base64url string. */
const b64 = (v: string): string => Buffer.from(v, 'base64').toString('base64');

function importError(message: string): StealthCoreBrowserError {
  return StealthCoreBrowserError.of('PASSKEY_IMPORT_FAILED', message);
}

/** Bitwarden writes a 16-byte credential id as a GUID and any other as `b64.<base64url>`. */
function bitwardenId(id: string): string {
  if (id.startsWith('b64.')) return b64(id.slice(4));
  if (/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id))
    return Buffer.from(id.replace(/-/g, ''), 'hex').toString('base64');
  return b64(id);
}

interface Candidate {
  rpId: string | undefined;
  credentialId: string | undefined;
  privateKey: string | undefined;
  userHandle: string | undefined;
  signCount: number;
  isResidentCredential: boolean;
  userName: string | undefined;
  userDisplayName: string | undefined;
  backupEligibility?: boolean;
  backupState?: boolean;
}

function fromCdp(e: Json): Candidate {
  const idValue = str(e['credentialId']);
  const key = str(e['privateKey']);
  const handle = str(e['userHandle']);
  return {
    rpId: str(e['rpId']),
    credentialId: idValue && b64(idValue),
    privateKey: key && b64(key),
    userHandle: handle && b64(handle),
    signCount: Number(e['signCount'] ?? 0),
    isResidentCredential: e['isResidentCredential'] !== false,
    userName: str(e['userName']),
    userDisplayName: str(e['userDisplayName']),
    ...(typeof e['backupEligibility'] === 'boolean'
      ? { backupEligibility: e['backupEligibility'] }
      : {}),
    ...(typeof e['backupState'] === 'boolean'
      ? { backupState: e['backupState'] }
      : {}),
  };
}

function fromBitwarden(e: Json): Candidate {
  const idValue = str(e['credentialId']);
  const key = str(e['keyValue']);
  const handle = str(e['userHandle']);
  return {
    rpId: str(e['rpId']),
    credentialId: idValue && bitwardenId(idValue),
    privateKey: key && b64(key),
    userHandle: handle && b64(handle),
    signCount: Number(e['counter'] ?? 0),
    isResidentCredential: String(e['discoverable']) !== 'false',
    userName: str(e['userName']),
    userDisplayName: str(e['userDisplayName']),
    // A synced passkey is backup eligible and backed up, and a site may check that this does not change.
    backupEligibility: true,
    backupState: true,
  };
}

function fromCxf(e: Json): Candidate {
  const idValue = str(e['credentialId']);
  const key = str(e['key']);
  const handle = str(e['userHandle']);
  return {
    rpId: str(e['rpId']),
    credentialId: idValue && b64(idValue),
    privateKey: key && b64(key),
    userHandle: handle && b64(handle),
    signCount: 0,
    isResidentCredential: true,
    userName: str(e['username']),
    userDisplayName: str(e['userDisplayName']),
    backupEligibility: true,
    backupState: true,
  };
}

function candidates(doc: unknown): {
  format: PasskeyFileFormat;
  found: Candidate[];
} {
  if (Array.isArray(doc))
    return { format: 'cdp', found: list(doc).map(fromCdp) };
  if (isObject(doc)) {
    if (doc['encrypted'] === true)
      throw importError(
        'the export is encrypted; export it again without encryption',
      );
    if (Array.isArray(doc['credentials']))
      return { format: 'cdp', found: list(doc['credentials']).map(fromCdp) };
    if (Array.isArray(doc['items'])) {
      const found = list(doc['items']).flatMap((item) =>
        isObject(item['login']) ? list(item['login']['fido2Credentials']) : [],
      );
      return { format: 'bitwarden', found: found.map(fromBitwarden) };
    }
    if (Array.isArray(doc['accounts'])) {
      const found = list(doc['accounts'])
        .flatMap((a) => list(a['items']))
        .flatMap((i) => list(i['credentials']))
        .filter((c) => c['type'] === 'passkey');
      return { format: 'cxf', found: found.map(fromCxf) };
    }
  }
  throw importError(
    'the file is not a CDP credential list, a Bitwarden JSON export or a CXF document',
  );
}

export function parsePasskeyFile(text: string): ParsedPasskeys {
  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch {
    // The parser's own message quotes the input, which may be a key: it is dropped.
    throw importError('the file is not valid JSON');
  }
  const { format, found } = candidates(doc);
  const passkeys: Passkey[] = [];
  const skipped: ParsedPasskeys['skipped'] = [];
  for (const c of found) {
    const { rpId, credentialId, privateKey } = c;
    if (!rpId || !credentialId || !privateKey) {
      skipped.push({
        rpId: rpId ?? '',
        reason: 'missing rpId, credentialId or private key',
      });
      continue;
    }
    try {
      createPrivateKey({
        key: Buffer.from(privateKey, 'base64'),
        format: 'der',
        type: 'pkcs8',
      });
    } catch {
      skipped.push({ rpId, reason: 'the private key is not a PKCS#8 key' });
      continue;
    }
    const { userHandle, userName, userDisplayName, signCount, ...rest } = c;
    passkeys.push({
      ...rest,
      rpId,
      credentialId,
      privateKey,
      signCount: Number.isInteger(signCount) && signCount >= 0 ? signCount : 0,
      // A discoverable credential cannot be added to an authenticator without a user handle.
      isResidentCredential: c.isResidentCredential && userHandle !== undefined,
      ...(userHandle ? { userHandle } : {}),
      ...(userName ? { userName } : {}),
      ...(userDisplayName ? { userDisplayName } : {}),
    });
  }
  return { format, passkeys, skipped };
}
