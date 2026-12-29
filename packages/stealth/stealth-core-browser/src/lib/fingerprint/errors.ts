/**
 * @adhd/stealth-core-browser — src/lib/fingerprint/errors.ts
 *
 * The three failure modes of TLS/HTTP fingerprint impersonation. Every throw
 * site under src/lib/fingerprint goes through `fingerprintError`; the class is
 * a StealthCoreBrowserError, so one `instanceof` covers every package error.
 */

import { StealthCoreBrowserError } from '../../errors.js'

export const FINGERPRINT_ERROR_CODES = [
  'FINGERPRINT_UNAVAILABLE',
  'FINGERPRINT_PROFILE_UNKNOWN',
  'FINGERPRINT_FAILED',
] as const

export type FingerprintErrorCode = (typeof FINGERPRINT_ERROR_CODES)[number]

/** Structured, machine-readable facts about a fingerprint failure. */
export interface FingerprintErrorDetail {
  /** Reason discriminator, e.g. `profile-unknown`, `timeout`, `body-too-large`. */
  reason?: string
  /** The profile name or resolved id the failure is about. */
  profile?: string
  /** The URL of a failed request. */
  url?: string
  /** The size bound of an oversized response body. */
  maxBytes?: number
  [key: string]: unknown
}

export interface FingerprintErrorInit {
  cause?: unknown
  detail?: FingerprintErrorDetail
}

/** A fingerprint failure: a StealthCoreBrowserError whose code is one of the three fingerprint codes. */
export class FingerprintError extends StealthCoreBrowserError {
  declare readonly code: FingerprintErrorCode
  declare readonly detail?: FingerprintErrorDetail

  constructor(code: FingerprintErrorCode, message: string, init: FingerprintErrorInit = {}) {
    super(code, message, init)
    this.name = 'FingerprintError'
  }
}

/** The single construction site for fingerprint failures. */
export function fingerprintError(code: FingerprintErrorCode, message: string, init: FingerprintErrorInit = {}): FingerprintError {
  return new FingerprintError(code, message, init)
}

/** True for a FingerprintError (optionally of one code). */
export function isFingerprintError(e: unknown, code?: FingerprintErrorCode): e is FingerprintError {
  return e instanceof FingerprintError && (code === undefined || e.code === code)
}
