/**
 * guards: applyFingerprintToChrome sends the wrong UA/client-hint metadata, forgets Accept-Language, or overrides Chrome for a non-Chromium profile (a UA/TLS mismatch).
 * tier: S
 * cites: f76bd47d [AC4]
 * plan: AC4 Chrome UA/CH override decision
 * teeth: red: the emitted Emulation.setUserAgentOverride params are asserted field by field; the non-Chromium case fails if any send call is made.
 */
import { describe, expect, it } from 'vitest'
import { applyFingerprintToChrome } from '../../../src/lib/fingerprint/chrome.js'
import type { ChromeSessionPort, FingerprintProfile } from '../../../src/lib/fingerprint/types.js'

function profile(overrides: Partial<FingerprintProfile> = {}): FingerprintProfile {
  return {
    id: 'chrome_149',
    family: 'chromium',
    os: 'macos',
    chromium: true,
    userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/149.0.0.0 Safari/537.36',
    headers: {
      'sec-ch-ua': '"Google Chrome";v="149", "Chromium";v="149", "Not)A;Brand";v="24"',
      'sec-ch-ua-mobile': '?0',
      'sec-ch-ua-platform': '"macOS"',
      'user-agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/149.0.0.0 Safari/537.36',
      'accept-language': 'en-US,en;q=0.9',
    },
    ...overrides,
  }
}

function fakeSession(): { session: ChromeSessionPort; sent: Array<{ method: string; params: Record<string, unknown> | undefined }> } {
  const sent: Array<{ method: string; params: Record<string, unknown> | undefined }> = []
  const session: ChromeSessionPort = {
    send: async (method, params) => {
      sent.push({ method, params })
      return {}
    },
  }
  return { session, sent }
}

describe('applyFingerprintToChrome [AC4]', () => {
  it('sets the UA, navigator.platform, Accept-Language and User-Agent Client Hints of a Chromium profile', async () => {
    const { session, sent } = fakeSession()
    const result = await applyFingerprintToChrome(session, profile({ os: 'windows', headers: { ...profile().headers, 'sec-ch-ua-platform': '"Windows"' } }))
    expect(result).toEqual({ identity: 'profile-aligned' })
    expect(sent).toHaveLength(1)
    expect(sent[0]?.method).toBe('Emulation.setUserAgentOverride')
    expect(sent[0]?.params).toMatchObject({
      userAgent: profile().userAgent,
      platform: 'Win32',
      acceptLanguage: 'en-US,en;q=0.9',
    })
    const metadata = sent[0]?.params?.['userAgentMetadata'] as Record<string, unknown>
    expect(metadata).toBeDefined()
    expect(metadata['brands']).toEqual([
      { brand: 'Google Chrome', version: '149' },
      { brand: 'Chromium', version: '149' },
      { brand: 'Not)A;Brand', version: '24' },
    ])
    expect(metadata['fullVersionList']).toEqual([
      { brand: 'Google Chrome', version: '149.0.0.0' },
      { brand: 'Chromium', version: '149.0.0.0' },
      { brand: 'Not)A;Brand', version: '24.0.0.0' },
    ])
    expect(metadata['platform']).toBe('Windows')
    expect(metadata['mobile']).toBe(false)
  })

  it('maps macOS to MacIntel and reports mobile for a mobile client hint', async () => {
    const { session, sent } = fakeSession()
    await applyFingerprintToChrome(session, profile({ headers: { ...profile().headers, 'sec-ch-ua-mobile': '?1' } }))
    expect(sent[0]?.params?.['platform']).toBe('MacIntel')
    expect((sent[0]?.params?.['userAgentMetadata'] as Record<string, unknown>)['mobile']).toBe(true)
  })

  it('leaves Chrome on its native identity for a non-Chromium profile without sending any override', async () => {
    const { session, sent } = fakeSession()
    const firefox = profile({
      id: 'firefox_151',
      family: 'firefox',
      chromium: false,
      userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:151.0) Gecko/20100101 Firefox/151.0',
      headers: { 'user-agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:151.0) Gecko/20100101 Firefox/151.0' },
    })
    const result = await applyFingerprintToChrome(session, firefox)
    expect(result).toEqual({ identity: 'chrome-native', reason: 'non-chromium-profile' })
    expect(sent).toEqual([])
  })
})
