/**
 * guards: the fingerprint adapters drop the profile identity, skip the IP pin or follow redirects on the PDF fallback, or ignore the body cap.
 * tier: S
 * cites: f76bd47d [AC5] [AC3]
 * plan: AC5 search wiring direct fetch + PDF fallback + Chrome leg; AC3 pinned address + manual redirect
 * teeth: red: each assertion fails if the adapter forwards the placeholder User-Agent, omits `resolve`, switches `redirect` to follow, or skips `bytes(maxBytes)`.
 */
import { describe, expect, it } from 'vitest'
import type { fingerprint } from '@adhd/stealth-core-browser'
import { fingerprintDirectFetch, fingerprintFetch } from '../../../src/lib/fetch/fingerprint.js'

interface CapturedRequest {
  url: string
  method?: string
  headers?: Record<string, string>
  redirect?: 'follow' | 'manual' | 'error'
  resolve?: Record<string, string | string[]>
  timeoutMs?: number
  signal?: AbortSignal
  body?: string | Uint8Array
}

function fakeTransport(response: {
  status?: number
  ok?: boolean
  url?: string
  location?: string | null
  text?: string
  bytes?: (maxBytes?: number) => Promise<Uint8Array>
} = {}): { transport: fingerprint.FingerprintTransport; requests: CapturedRequest[]; bytesCalls: Array<number | undefined> } {
  const requests: CapturedRequest[] = []
  const bytesCalls: Array<number | undefined> = []
  const status = response.status ?? 200
  const body = new TextEncoder().encode(response.text ?? 'payload')
  const transport: fingerprint.FingerprintTransport = {
    profile: {
      id: 'chrome_149',
      family: 'chromium',
      os: 'macos',
      chromium: true,
      userAgent: 'Chrome UA',
      headers: { 'user-agent': 'Chrome UA' },
    },
    request: async (req) => {
      requests.push(req)
      return {
        status,
        ok: response.ok ?? (status >= 200 && status < 300),
        url: response.url ?? req.url,
        headers: { get: (name) => (name.toLowerCase() === 'location' ? (response.location ?? null) : null) },
        bytes: async (maxBytes) => {
          bytesCalls.push(maxBytes)
          if (response.bytes) return response.bytes(maxBytes)
          return body
        },
        text: async () => new TextDecoder().decode(body),
      }
    },
    close: async () => undefined,
  }
  return { transport, requests, bytesCalls }
}

describe('fingerprintFetch [AC5]', () => {
  it('drops the placeholder User-Agent, keeps the caller headers and returns status, url, headers and text', async () => {
    const { transport, requests } = fakeTransport({ text: '{"ok":true}', url: 'https://api.test/final' })
    const fetchImpl = fingerprintFetch(transport)
    const res = await fetchImpl('https://api.test/search', { headers: { Accept: 'application/json', 'User-Agent': 'stealth-search/0.1', 'X-Trace': 't' } })
    expect(res.status).toBe(200)
    expect(res.ok).toBe(true)
    expect(res.url).toBe('https://api.test/final')
    expect(res.headers.get('location')).toBeNull()
    expect(await res.text()).toBe('{"ok":true}')
    expect(requests).toHaveLength(1)
    expect(requests[0]?.url).toBe('https://api.test/search')
    expect(requests[0]?.headers).toEqual({ Accept: 'application/json', 'X-Trace': 't' })
  })

  it('maps redirect and signal to the transport request', async () => {
    const { transport, requests } = fakeTransport()
    const fetchImpl = fingerprintFetch(transport)
    const controller = new AbortController()
    await fetchImpl('https://api.test/a', { redirect: 'manual', signal: controller.signal })
    await fetchImpl('https://api.test/b', { redirect: 'error' })
    await fetchImpl('https://api.test/c')
    expect(requests[0]?.redirect).toBe('manual')
    expect(requests[0]?.signal).toBe(controller.signal)
    expect(requests[1]?.redirect).toBe('error')
    expect(requests[2]?.redirect).toBe('follow')
  })
})

describe('fingerprintDirectFetch [AC3] [AC5]', () => {
  it('pins a hostname to the validated address, never follows a redirect, strips the UA and caps the body', async () => {
    const { transport, requests, bytesCalls } = fakeTransport({ text: 'pdf-bytes' })
    const direct = fingerprintDirectFetch(transport)
    const res = await direct('https://example.test/doc.pdf', '93.184.216.34', { headers: { 'User-Agent': 'FETCH_UA', Accept: 'application/pdf,*/*' }, maxBytes: 4096, timeoutMs: 1234 })
    expect(res.status).toBe(200)
    expect(res.location).toBeNull()
    expect(new TextDecoder().decode(res.body)).toBe('pdf-bytes')
    expect(requests[0]).toMatchObject({
      url: 'https://example.test/doc.pdf',
      redirect: 'manual',
      resolve: { 'example.test': '93.184.216.34' },
      timeoutMs: 1234,
      headers: { Accept: 'application/pdf,*/*' },
    })
    expect(requests[0]?.headers?.['User-Agent']).toBeUndefined()
    expect(bytesCalls).toEqual([4096])
  })

  it('does not pass a resolve map for an IP-literal URL', async () => {
    const { transport, requests } = fakeTransport()
    const direct = fingerprintDirectFetch(transport)
    await direct('https://[::1]:8443/doc.pdf', '::1', { headers: {}, maxBytes: 10, timeoutMs: 100 })
    expect(requests[0]?.resolve).toBeUndefined()
  })

  it('returns status and Location for a 3xx without reading the body', async () => {
    const { transport, bytesCalls } = fakeTransport({ status: 302, location: 'https://elsewhere.test/doc.pdf', ok: false })
    const direct = fingerprintDirectFetch(transport)
    const res = await direct('https://example.test/doc.pdf', '93.184.216.34', { headers: {}, maxBytes: 10, timeoutMs: 100 })
    expect(res.status).toBe(302)
    expect(res.location).toBe('https://elsewhere.test/doc.pdf')
    expect(res.body).toHaveLength(0)
    expect(bytesCalls).toEqual([])
  })

  it('propagates an oversized-body failure from the transport', async () => {
    const { transport } = fakeTransport({
      bytes: async () => {
        throw Object.assign(new Error('too large'), { code: 'FINGERPRINT_FAILED', detail: { reason: 'body-too-large' } })
      },
    })
    const direct = fingerprintDirectFetch(transport)
    const err = await direct('https://example.test/doc.pdf', '93.184.216.34', { headers: {}, maxBytes: 10, timeoutMs: 100 }).catch((e: unknown) => e)
    expect(err).toMatchObject({ code: 'FINGERPRINT_FAILED', detail: { reason: 'body-too-large' } })
  })
})
