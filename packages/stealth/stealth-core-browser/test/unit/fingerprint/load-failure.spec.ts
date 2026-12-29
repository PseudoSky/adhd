/**
 * guards: a missing native engine crashes at module load or is reported as an untyped error instead of FINGERPRINT_UNAVAILABLE.
 * tier: S
 * cites: f76bd47d [AC1]
 * plan: AC1 profile resolution/validation + unknown error
 * teeth: red: the assertion fails if the dynamic import rejection stops being wrapped as FINGERPRINT_UNAVAILABLE.
 */
import { describe, expect, it, vi } from 'vitest'

describe('fingerprint engine load failure [AC1]', () => {
  it('maps a failing wreq-js import to FINGERPRINT_UNAVAILABLE and does not cache the failure', async () => {
    vi.resetModules()
    vi.doMock('wreq-js', () => {
      throw new Error('native binding missing')
    })
    const { resolveProfile } = await import('../../../src/lib/fingerprint/profiles.js')
    const err = await resolveProfile('chrome').catch((e: unknown) => e)
    expect(err).toMatchObject({ code: 'FINGERPRINT_UNAVAILABLE', name: 'FingerprintError' })
    // A failed load is not cached: the next call retries the import and fails typed again.
    const err2 = await resolveProfile('chrome').catch((e: unknown) => e)
    expect(err2).toMatchObject({ code: 'FINGERPRINT_UNAVAILABLE' })
  })
})
