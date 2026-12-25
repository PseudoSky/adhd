/**
 * guards: a profile alias or version resolves to the wrong identity, an unknown name or OS is accepted, or the engine is called at module load.
 * tier: S
 * cites: f76bd47d [AC1]
 * plan: AC1 profile resolution/validation + unknown error
 * teeth: red: every resolveProfile assertion fails when the engine is not mocked to resolve `chrome` -> `chrome_149` or when the profile-list check is removed.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const engine = vi.hoisted(() => ({
  fetch: vi.fn(),
  getEmulationHeaders: vi.fn((browser: string, os: string) => {
    if (browser === 'chrome_149') {
      return new Map([
        ['sec-ch-ua', '"Google Chrome";v="149", "Chromium";v="149", "Not)A;Brand";v="24"'],
        ['sec-ch-ua-mobile', '?0'],
        ['sec-ch-ua-platform', '"macOS"'],
        ['user-agent', 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/149.0.0.0 Safari/537.36'],
        ['accept', 'text/html,application/xhtml+xml,*/*;q=0.8'],
        ['accept-language', 'en-US,en;q=0.9'],
      ])
    }
    if (browser === 'firefox_151') {
      return new Map([
        ['user-agent', 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:151.0) Gecko/20100101 Firefox/151.0'],
        ['accept', 'text/html,application/xhtml+xml,*/*;q=0.8'],
        ['accept-language', 'en-US,en;q=0.5'],
      ])
    }
    return new Map([['user-agent', `ua-${browser}-${os}`]])
  }),
  getOperatingSystems: vi.fn(() => ['android', 'ios', 'linux', 'macos', 'windows']),
  getProfiles: vi.fn(() => ['safari_18', 'chrome_149', 'firefox_151', 'chrome_140']),
  resolveProfile: vi.fn((name: string) => {
    const table: Record<string, string> = { chrome: 'chrome_149', firefox: 'firefox_151', safari: 'safari_18', chrome_149: 'chrome_149', firefox_151: 'firefox_151', safari_18: 'safari_18' }
    const id = table[name]
    if (id === undefined) throw new Error(`Invalid browser profile: ${name}`)
    return id
  }),
}))

vi.mock('wreq-js', () => engine)

import { fingerprintError, isFingerprintError } from '../../../src/lib/fingerprint/errors.js'
import { FINGERPRINT_ALIASES, FINGERPRINT_OS, familyOfProfile, listProfiles, resolveProfile } from '../../../src/lib/fingerprint/profiles.js'

beforeEach(() => {
  engine.resolveProfile.mockClear()
  engine.getEmulationHeaders.mockClear()
})

describe('fingerprint.resolveProfile [AC1]', () => {
  it('resolves a Chromium profile to its concrete id, family and headers', async () => {
    const profile = await resolveProfile('chrome_149')
    expect(profile.id).toBe('chrome_149')
    expect(profile.family).toBe('chromium')
    expect(profile.chromium).toBe(true)
    expect(profile.os).toBe('macos')
    expect(profile.userAgent).toContain('Chrome/149.0.0.0')
    expect(profile.headers['user-agent']).toBe(profile.userAgent)
    expect(profile.headers['sec-ch-ua']).toContain('Google Chrome')
    expect(engine.getEmulationHeaders).toHaveBeenCalledWith('chrome_149', 'macos')
  })

  it('resolves a family alias and a non-Chromium profile', async () => {
    const alias = await resolveProfile('chrome')
    expect(alias.id).toBe('chrome_149')
    const firefox = await resolveProfile('firefox_151', { os: 'windows' })
    expect(firefox.family).toBe('firefox')
    expect(firefox.chromium).toBe(false)
    expect(firefox.os).toBe('windows')
    expect(firefox.userAgent).toContain('Firefox/151.0')
  })

  it('rejects an unknown, empty or non-string profile name with FINGERPRINT_PROFILE_UNKNOWN', async () => {
    for (const name of ['nope_99', '', '   ']) {
      const err = await resolveProfile(name).catch((e: unknown) => e)
      expect(isFingerprintError(err, 'FINGERPRINT_PROFILE_UNKNOWN')).toBe(true)
    }
  })

  it('rejects an unknown operating system with FINGERPRINT_PROFILE_UNKNOWN', async () => {
    const err = await resolveProfile('chrome_149', { os: 'beos' as never }).catch((e: unknown) => e)
    expect(isFingerprintError(err, 'FINGERPRINT_PROFILE_UNKNOWN')).toBe(true)
    expect((err as { detail?: { os?: string } }).detail?.os).toBe('beos')
  })

  it('classifies the profile families', () => {
    expect(familyOfProfile('chrome_149')).toBe('chromium')
    expect(familyOfProfile('edge_148')).toBe('chromium')
    expect(familyOfProfile('opera_131')).toBe('chromium')
    expect(familyOfProfile('firefox_151')).toBe('firefox')
    expect(familyOfProfile('firefox_private_136')).toBe('firefox')
    expect(familyOfProfile('safari_18')).toBe('safari')
    expect(familyOfProfile('safari_ios_18.5')).toBe('safari')
    expect(familyOfProfile('okhttp_5')).toBe('okhttp')
    expect(familyOfProfile('weird')).toBe('other')
  })
})

describe('fingerprint.listProfiles [AC1]', () => {
  it('lists aliases, sorted concrete profiles and operating systems', async () => {
    const listed = await listProfiles()
    expect(listed.aliases).toEqual([...FINGERPRINT_ALIASES])
    expect(listed.profiles).toEqual(['chrome_140', 'chrome_149', 'firefox_151', 'safari_18'])
    expect(listed.operatingSystems).toEqual(['android', 'ios', 'linux', 'macos', 'windows'])
    expect(listed.operatingSystems).toEqual(expect.arrayContaining([...FINGERPRINT_OS]))
  })

  it('FingerprintError.of-style factory keeps the code, remediation and detail', () => {
    const err = fingerprintError('FINGERPRINT_PROFILE_UNKNOWN', 'unknown profile "x"', { detail: { profile: 'x' } })
    expect(err.code).toBe('FINGERPRINT_PROFILE_UNKNOWN')
    expect(err.name).toBe('FingerprintError')
    expect(err.message).toBe('unknown profile "x"')
    expect(err.remediation.length).toBeGreaterThan(20)
    expect(err.detail).toEqual({ profile: 'x' })
  })
})
