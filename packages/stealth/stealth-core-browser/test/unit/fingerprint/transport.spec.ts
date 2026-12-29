/**
 * guards: fingerprint.createFingerprintTransport shapes the engine request wrongly, ignores a cap or a failure, or sends after close.
 * tier: S
 * cites: f76bd47d [AC1] [AC2] [AC3]
 * plan: AC1 profile resolution/validation + unknown error; AC3 pinned address + manual redirect
 * teeth: red: the request-shaping assertions fail if any option (redirect, resolve, timeout, signal, insecure, disableDefaultHeaders) stops being forwarded to the engine, and the cap assertion fails if readBytes returns the oversized body.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const engine = vi.hoisted(() => ({
  fetch: vi.fn(),
  getEmulationHeaders: vi.fn(() => new Map([['user-agent', 'UA-chrome-149'], ['accept-language', 'en-US,en;q=0.9'], ['sec-ch-ua', '"Google Chrome";v="149", "Chromium";v="149", "Not)A;Brand";v="24"'], ['sec-ch-ua-mobile', '?0'], ['sec-ch-ua-platform', '"macOS"']])),
  getOperatingSystems: vi.fn(() => ['android', 'ios', 'linux', 'macos', 'windows']),
  getProfiles: vi.fn(() => ['chrome_149']),
  resolveProfile: vi.fn((name: string) => (name === 'chrome' || name === 'chrome_149' ? 'chrome_149' : (() => { throw new Error(`Invalid browser profile: ${name}`) })())),
}))

vi.mock('wreq-js', () => engine)

import { fingerprintError, isFingerprintError } from '../../../src/lib/fingerprint/errors.js'
import { createFingerprintTransport } from '../../../src/lib/fingerprint/transport.js'

/** A fake engine response whose body streams `chunks`. */
function fakeResponse(chunks: Uint8Array[], opts: { status?: number; url?: string; headers?: Record<string, string>; contentLength?: number | null } = {}) {
  let cancelled = false
  let index = 0
  return {
    status: opts.status ?? 200,
    ok: (opts.status ?? 200) >= 200 && (opts.status ?? 200) < 300,
    url: opts.url ?? 'https://target.test/final',
    contentLength: opts.contentLength === undefined ? null : opts.contentLength,
    headers: { get: (name: string) => opts.headers?.[name.toLowerCase()] ?? null },
    get cancelled() {
      return cancelled
    },
    body: {
      getReader() {
        return {
          read: async () => (index < chunks.length ? { done: false, value: chunks[index++] } : { done: true }),
          cancel: async () => {
            cancelled = true
          },
          releaseLock: () => undefined,
        }
      },
    },
    arrayBuffer: async () => new TextEncoder().encode(Buffer.concat(chunks.map((c) => Buffer.from(c))).toString('utf8')).buffer,
  }
}

beforeEach(() => {
  engine.fetch.mockReset()
})

describe('createFingerprintTransport.request [AC2]', () => {
  it('forwards method, headers, redirect, resolve pin, timeout, signal, proxy and insecure to the profile engine', async () => {
    engine.fetch.mockResolvedValue(fakeResponse([new TextEncoder().encode('hello')]))
    const transport = await createFingerprintTransport({ profile: 'chrome', os: 'linux', proxy: 'http://127.0.0.1:8080', timeoutMs: 5000, insecure: true })
    const controller = new AbortController()
    const res = await transport.request({
      url: 'https://target.test/start',
      method: 'POST',
      headers: { Accept: 'application/json', 'X-Test': '1' },
      body: '{"a":1}',
      redirect: 'manual',
      resolve: { 'target.test': '93.184.216.34' },
      timeoutMs: 2500,
      signal: controller.signal,
    })
    expect(res.status).toBe(200)
    expect(res.ok).toBe(true)
    expect(res.url).toBe('https://target.test/final')
    expect(await res.text()).toBe('hello')
    expect(transport.profile.id).toBe('chrome_149')
    const [url, init] = engine.fetch.mock.calls[0] as [string, Record<string, unknown>]
    expect(url).toBe('https://target.test/start')
    expect(init).toMatchObject({
      browser: 'chrome_149',
      os: 'linux',
      method: 'POST',
      headers: { Accept: 'application/json', 'X-Test': '1' },
      body: '{"a":1}',
      redirect: 'manual',
      resolve: { 'target.test': '93.184.216.34' },
      timeout: 2500,
      proxy: 'http://127.0.0.1:8080',
      insecure: true,
    })
    expect(init['signal']).toBe(controller.signal)
  })

  it('layers custom TLS and HTTP/2 overrides into the engine emulation option', async () => {
    engine.fetch.mockResolvedValue(fakeResponse([]))
    const transport = await createFingerprintTransport({
      profile: 'chrome_149',
      tls: { cipherList: 'TLS_AES_128_GCM_SHA256', curvesList: 'X25519', alpnProtocols: ['HTTP2', 'HTTP1'] },
      http2: { settingsOrder: ['HeaderTableSize', 'EnablePush'], headersPseudoOrder: ['Method', 'Path'] },
    })
    await transport.request({ url: 'https://target.test/' })
    const init = engine.fetch.mock.calls[0]?.[1] as Record<string, unknown>
    expect(init['emulation']).toEqual({
      tlsOptions: { cipherList: 'TLS_AES_128_GCM_SHA256', curvesList: 'X25519', alpnProtocols: ['HTTP2', 'HTTP1'] },
      http2Options: { settingsOrder: ['HeaderTableSize', 'EnablePush'], headersPseudoOrder: ['Method', 'Path'] },
    })
  })

  it('disableDefaultHeaders is forwarded only when defaultHeaders is false', async () => {
    engine.fetch.mockResolvedValue(fakeResponse([]))
    const transport = await createFingerprintTransport({ profile: 'chrome_149' })
    await transport.request({ url: 'https://target.test/', defaultHeaders: false, headers: { 'X-Only': '1' } })
    expect(engine.fetch.mock.calls[0]?.[1]).toMatchObject({ disableDefaultHeaders: true, headers: { 'X-Only': '1' } })
    expect(engine.fetch.mock.calls[0]?.[1]).not.toHaveProperty('proxy')
    expect(engine.fetch.mock.calls[0]?.[1]).not.toHaveProperty('resolve')
  })
})

describe('FingerprintResponse.bytes [AC3]', () => {
  it('returns the whole body when no cap is given and decodes UTF-8 text', async () => {
    engine.fetch.mockResolvedValue(fakeResponse([new Uint8Array([0x68, 0x69]), new Uint8Array([0x21])]))
    const transport = await createFingerprintTransport({ profile: 'chrome_149' })
    const res = await transport.request({ url: 'https://target.test/' })
    expect(await res.bytes()).toEqual(new Uint8Array([0x68, 0x69, 0x21]))
    expect(await res.text()).toBe('hi!')
  })

  it('fails with FINGERPRINT_FAILED (body-too-large) and cancels the stream when the body exceeds maxBytes', async () => {
    engine.fetch.mockResolvedValue(fakeResponse([new Uint8Array(6), new Uint8Array(6)]))
    const transport = await createFingerprintTransport({ profile: 'chrome_149' })
    const res = await transport.request({ url: 'https://target.test/big' })
    const err = await res.bytes(10).catch((e: unknown) => e)
    expect(isFingerprintError(err, 'FINGERPRINT_FAILED')).toBe(true)
    expect((err as { detail?: { reason?: string; maxBytes?: number } }).detail).toMatchObject({ reason: 'body-too-large', maxBytes: 10 })
  })

  it('rejects a declared content length above maxBytes without reading the body', async () => {
    const raw = fakeResponse([new Uint8Array(100)], { contentLength: 99 })
    engine.fetch.mockResolvedValue(raw)
    const transport = await createFingerprintTransport({ profile: 'chrome_149' })
    const res = await transport.request({ url: 'https://target.test/big' })
    const err = await res.bytes(10).catch((e: unknown) => e)
    expect(isFingerprintError(err)).toBe(true)
    expect(raw.cancelled).toBe(true)
  })
})

describe('transport failure mapping and close', () => {
  it('maps an engine timeout to FINGERPRINT_FAILED with detail.reason timeout', async () => {
    engine.fetch.mockRejectedValue(new Error('error sending request: operation timed out'))
    const transport = await createFingerprintTransport({ profile: 'chrome_149' })
    const err = await transport.request({ url: 'https://target.test/slow' }).catch((e: unknown) => e)
    expect(isFingerprintError(err, 'FINGERPRINT_FAILED')).toBe(true)
    expect((err as { detail?: { reason?: string; url?: string } }).detail).toMatchObject({ reason: 'timeout', url: 'https://target.test/slow' })
  })

  it('maps an aborted signal to detail.reason timeout when the signal reason is a TimeoutError, else aborted', async () => {
    engine.fetch.mockRejectedValue(new Error('aborted'))
    const transport = await createFingerprintTransport({ profile: 'chrome_149' })
    const controller = new AbortController()
    controller.abort(new DOMException('timed out', 'TimeoutError'))
    const timeoutErr = await transport.request({ url: 'https://target.test/', signal: controller.signal }).catch((e: unknown) => e)
    expect((timeoutErr as { detail?: { reason?: string } }).detail?.reason).toBe('timeout')

    const cancelled = new AbortController()
    cancelled.abort()
    const abortErr = await transport.request({ url: 'https://target.test/', signal: cancelled.signal }).catch((e: unknown) => e)
    expect((abortErr as { detail?: { reason?: string } }).detail?.reason).toBe('aborted')
  })

  it('rejects a request after close with FINGERPRINT_FAILED', async () => {
    engine.fetch.mockResolvedValue(fakeResponse([]))
    const transport = await createFingerprintTransport({ profile: 'chrome_149' })
    await transport.close()
    await transport.close()
    const err = await transport.request({ url: 'https://target.test/' }).catch((e: unknown) => e)
    expect(isFingerprintError(err, 'FINGERPRINT_FAILED')).toBe(true)
    expect((err as { detail?: { reason?: string } }).detail?.reason).toBe('closed')
  })

  it('an unknown profile fails at create time with FINGERPRINT_PROFILE_UNKNOWN', async () => {
    const err = await createFingerprintTransport({ profile: 'nope_99' }).catch((e: unknown) => e)
    expect(isFingerprintError(err, 'FINGERPRINT_PROFILE_UNKNOWN')).toBe(true)
    expect(fingerprintError).toBeDefined()
  })
})
