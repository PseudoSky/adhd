/**
 * @adhd/stealth-core-browser — src/lib/fingerprint/index.ts
 *
 * Barrel of the fingerprint namespace (named exports only, ADR-0003).
 */
export { FINGERPRINT_ALIASES, FINGERPRINT_OS, familyOfProfile, listProfiles, resolveProfile } from './profiles.js'
export { createFingerprintTransport } from './transport.js'
export { applyFingerprintToChrome } from './chrome.js'
export { FingerprintError, FINGERPRINT_ERROR_CODES, fingerprintError, isFingerprintError } from './errors.js'
export type { FingerprintErrorCode, FingerprintErrorDetail, FingerprintErrorInit } from './errors.js'
export type {
  ChromeIdentityResult,
  ChromeSessionPort,
  CreateFingerprintTransportOptions,
  FingerprintAlpn,
  FingerprintFamily,
  FingerprintHeaders,
  FingerprintHttp2Overrides,
  FingerprintHttp2PseudoHeader,
  FingerprintHttp2Setting,
  FingerprintOs,
  FingerprintProfile,
  FingerprintProfileName,
  FingerprintProfiles,
  FingerprintRequest,
  FingerprintResponse,
  FingerprintTlsOverrides,
  FingerprintTlsVersion,
  FingerprintTransport,
  ResolveProfileOptions,
} from './types.js'
