/**
 * @adhd/stealth-core-browser — src/lib/fingerprint/profiles.ts
 *
 * The profile catalog: resolve a profile alias or version to the concrete id
 * and the HTTP identity (User-Agent, client hints, Accept*) the engine sends
 * for it, and list the names it accepts.
 *
 * The native engine (`wreq-js`) is loaded lazily on the first call, so a
 * consumer that never touches `fingerprint` never loads the native binding.
 */

import { fingerprintError } from './errors.js'
import type { FingerprintFamily, FingerprintOs, FingerprintProfile, FingerprintProfiles, ResolveProfileOptions } from './types.js'

/** Family aliases the engine understands; each resolves to the newest profile of its family. */
export const FINGERPRINT_ALIASES = [
  'chrome',
  'edge',
  'firefox',
  'firefox_android',
  'firefox_private',
  'okhttp',
  'opera',
  'safari',
  'safari_ipad',
  'safari_ios',
] as const

/** The operating systems the engine can emulate. */
export const FINGERPRINT_OS: readonly FingerprintOs[] = ['windows', 'macos', 'linux', 'android', 'ios']

type EngineModule = typeof import('wreq-js')

let enginePromise: Promise<EngineModule> | undefined

/** Load the native engine once; a failed load is not cached, so a later call retries. */
export async function loadFingerprintEngine(): Promise<EngineModule> {
  if (!enginePromise) {
    const attempt = import('wreq-js')
    enginePromise = attempt
    attempt.catch(() => {
      if (enginePromise === attempt) enginePromise = undefined
    })
  }
  try {
    return await enginePromise
  } catch (cause) {
    const detail = cause instanceof Error ? cause.message : String(cause)
    throw fingerprintError('FINGERPRINT_UNAVAILABLE', `cannot load the TLS impersonation engine wreq-js (${detail})`, { cause })
  }
}

/** Family of a concrete profile id. */
export function familyOfProfile(id: string): FingerprintFamily {
  if (/^(chrome|edge|opera)_/.test(id)) return 'chromium'
  if (/^firefox/.test(id)) return 'firefox'
  if (/^safari/.test(id)) return 'safari'
  if (/^okhttp/.test(id)) return 'okhttp'
  return 'other'
}

/**
 * Resolve a profile alias or concrete id to its id and HTTP identity.
 * Throws FINGERPRINT_PROFILE_UNKNOWN for an unknown name or operating system.
 */
export async function resolveProfile(name: string, options: ResolveProfileOptions = {}): Promise<FingerprintProfile> {
  const wreq = await loadFingerprintEngine()
  const wanted = typeof name === 'string' ? name.trim() : ''
  if (wanted === '') {
    throw fingerprintError('FINGERPRINT_PROFILE_UNKNOWN', 'a fingerprint profile is required (for example "chrome" or "chrome_149")', {
      detail: { reason: 'profile-unknown', profile: String(name) },
    })
  }
  const os = options.os ?? 'macos'
  if (!FINGERPRINT_OS.includes(os)) {
    throw fingerprintError('FINGERPRINT_PROFILE_UNKNOWN', `unknown fingerprint operating system "${String(os)}" (use one of ${FINGERPRINT_OS.join(', ')})`, {
      detail: { reason: 'os-unknown', os: String(os) },
    })
  }
  let id: string
  try {
    id = wreq.resolveProfile(wanted as never)
  } catch (cause) {
    throw fingerprintError('FINGERPRINT_PROFILE_UNKNOWN', `unknown fingerprint profile "${wanted}" (use one from fingerprint.listProfiles, for example "chrome", "chrome_149", "firefox_151" or "safari_18")`, {
      cause,
      detail: { reason: 'profile-unknown', profile: wanted },
    })
  }
  let rawHeaders: Iterable<[string, string]>
  try {
    rawHeaders = wreq.getEmulationHeaders(id as never, os as never)
  } catch (cause) {
    const detail = cause instanceof Error ? cause.message : String(cause)
    throw fingerprintError('FINGERPRINT_FAILED', `the engine could not build the headers of profile "${id}" (${detail})`, {
      cause,
      detail: { profile: id, os },
    })
  }
  const headers: Record<string, string> = {}
  for (const [key, value] of rawHeaders) headers[key.toLowerCase()] = value
  const userAgent = headers['user-agent']
  if (userAgent === undefined) {
    throw fingerprintError('FINGERPRINT_FAILED', `the engine returned no user-agent header for profile "${id}"`, { detail: { profile: id, os } })
  }
  const family = familyOfProfile(id)
  return { id, family, os, chromium: family === 'chromium', userAgent, headers }
}

/** List the aliases, concrete profiles and operating systems the engine accepts. */
export async function listProfiles(): Promise<FingerprintProfiles> {
  const wreq = await loadFingerprintEngine()
  return {
    aliases: [...FINGERPRINT_ALIASES],
    profiles: [...wreq.getProfiles()].sort(),
    operatingSystems: [...wreq.getOperatingSystems()].sort(),
  }
}
