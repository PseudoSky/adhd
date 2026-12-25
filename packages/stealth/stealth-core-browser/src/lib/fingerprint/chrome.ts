/**
 * @adhd/stealth-core-browser — src/lib/fingerprint/chrome.ts
 *
 * Align Chrome's HTTP identity with a profile. Chrome's TLS handshake is
 * already the installed Chrome's native one (no `--enable-automation`, no
 * plugin), so a Chromium-family profile can be reproduced on the browser leg
 * by overriding the User-Agent, the User-Agent Client Hints and
 * Accept-Language through CDP `Emulation.setUserAgentOverride`. A non-Chromium
 * profile (Firefox, Safari, OkHttp) is NOT forced onto Chrome, because a
 * Firefox UA over Chrome's Chrome TLS fingerprint would be a mismatched pair:
 * the browser leg keeps Chrome's native identity and reports `chrome-native`.
 */

import type { ChromeIdentityResult, ChromeSessionPort, FingerprintOs, FingerprintProfile } from './types.js'

interface BrandVersion {
  brand: string
  version: string
}

/** Parse a `sec-ch-ua` header (`"Brand";v="149", ...`) into brands. */
function parseBrands(value: string | undefined): BrandVersion[] | undefined {
  if (value === undefined || value.trim() === '') return undefined
  const brands: BrandVersion[] = []
  const re = /"((?:[^"\\]|\\.)*)"\s*;\s*v="([^"]*)"/g
  let match: RegExpExecArray | null
  while ((match = re.exec(value)) !== null) {
    brands.push({ brand: (match[1] ?? '').replace(/\\"/g, '"'), version: match[2] ?? '' })
  }
  return brands.length > 0 ? brands : undefined
}

function unquote(value: string | undefined): string | undefined {
  if (value === undefined) return undefined
  const trimmed = value.trim()
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) return trimmed.slice(1, -1)
  return trimmed
}

/** The `navigator.platform` string Chrome reports for an emulated operating system. */
function navigatorPlatform(os: FingerprintOs): string {
  switch (os) {
    case 'windows':
      return 'Win32'
    case 'linux':
      return 'Linux x86_64'
    case 'android':
      return 'Linux armv8l'
    case 'ios':
      return 'iPhone'
    default:
      return 'MacIntel'
  }
}

/** The full version from the user agent (for the brands that are the browser itself). */
function userAgentFullVersion(userAgent: string): string | undefined {
  const m = /\b(?:Chrome|Edg|OPR|Firefox)\/(\d+(?:\.\d+){0,3})/.exec(userAgent)
  return m?.[1]
}

function fullVersionList(brands: readonly BrandVersion[], userAgent: string): BrandVersion[] {
  const full = userAgentFullVersion(userAgent)
  return brands.map((b) => {
    const browserBrand = b.brand === 'Google Chrome' || b.brand === 'Chromium' || b.brand === 'Microsoft Edge' || b.brand === 'Opera'
    return { brand: b.brand, version: full !== undefined && browserBrand && full.startsWith(`${b.version}.`) ? full : `${b.version}.0.0.0` }
  })
}

/** Build the `userAgentMetadata` object of `Emulation.setUserAgentOverride`. */
function userAgentMetadata(profile: FingerprintProfile): Record<string, unknown> | undefined {
  const brands = parseBrands(profile.headers['sec-ch-ua'])
  if (!brands) return undefined
  const metadata: Record<string, unknown> = {
    brands,
    fullVersionList: fullVersionList(brands, profile.userAgent),
    mobile: profile.headers['sec-ch-ua-mobile'] === '?1',
  }
  const platform = unquote(profile.headers['sec-ch-ua-platform'])
  if (platform !== undefined && platform !== '') metadata['platform'] = platform
  return metadata
}

/**
 * Apply a profile to a Chrome page session. Chromium-family profiles override
 * User-Agent, User-Agent Client Hints, Accept-Language and `navigator.platform`;
 * any other profile is left on Chrome's native identity (see the module note).
 */
export async function applyFingerprintToChrome(session: ChromeSessionPort, profile: FingerprintProfile): Promise<ChromeIdentityResult> {
  if (!profile.chromium) return { identity: 'chrome-native', reason: 'non-chromium-profile' }
  const params: Record<string, unknown> = {
    userAgent: profile.userAgent,
    platform: navigatorPlatform(profile.os),
  }
  const acceptLanguage = profile.headers['accept-language']
  if (acceptLanguage !== undefined) params['acceptLanguage'] = acceptLanguage
  const metadata = userAgentMetadata(profile)
  if (metadata !== undefined) params['userAgentMetadata'] = metadata
  await session.send('Emulation.setUserAgentOverride', params)
  return { identity: 'profile-aligned' }
}
