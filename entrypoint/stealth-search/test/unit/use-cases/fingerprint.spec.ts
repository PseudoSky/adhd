/**
 * guards: a fingerprint profile is resolved but never used by the non-browser paths, a non-Chromium profile is forced onto Chrome, an unknown profile opens Chrome, or the default (no fingerprint) path changes.
 * tier: S
 * cites: f76bd47d [AC5] [AC6]
 * plan: AC5 search wiring direct fetch + PDF fallback + Chrome leg; AC6 native default unchanged
 * teeth: red: each assertion fails if the transport seam is not wired into the direct JSON fetch or the PDF fallback, if the fingerprint report/close is missing, or if the omitted-fingerprint path starts a transport.
 */
import { describe, expect, it, vi } from 'vitest'
import { fingerprint } from '@adhd/stealth-core-browser'
import type { FetchDeps, FetchSession } from '../../../src/lib/fetch/fetch.js'
import { domSearch } from '../../../src/lib/dom.js'
import type { FingerprintPort } from '../../../src/lib/search.js'
import { FakePage, fixture, makeClock, makeDeps } from '../../helpers/engine/harness.js'
import { input, makeWorld } from '../../helpers/verbs/harness.js'

const CHROME: fingerprint.FingerprintProfile = {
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
}

const FIREFOX: fingerprint.FingerprintProfile = {
  id: 'firefox_151',
  family: 'firefox',
  os: 'macos',
  chromium: false,
  userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:151.0) Gecko/20100101 Firefox/151.0',
  headers: { 'user-agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:151.0) Gecko/20100101 Firefox/151.0' },
}

const NPM_BODY = JSON.stringify({
  objects: [{ package: { name: 'vite', version: '5.0.0', description: 'Next generation frontend tooling', links: { npm: 'https://www.npmjs.com/package/vite' } }, publisher: { username: 'p' } }],
})

type TransportRequest = Parameters<fingerprint.FingerprintTransport['request']>[0]

function fakePort(options: { profile?: fingerprint.FingerprintProfile; text?: string; bytes?: Uint8Array; requests?: TransportRequest[]; closes?: number[] } = {}): FingerprintPort {
  const requests = options.requests ?? []
  const closes = options.closes ?? []
  return {
    resolve: async (name: string) => {
      if (name === 'chrome_149' || name === 'chrome') return CHROME
      if (name === 'firefox_151') return FIREFOX
      throw fingerprint.fingerprintError('FINGERPRINT_PROFILE_UNKNOWN', `unknown fingerprint profile "${name}"`, { detail: { reason: 'profile-unknown', profile: name } })
    },
    create: async (p) => {
      const transport: fingerprint.FingerprintTransport = {
        profile: p,
        request: async (req) => {
          requests.push(req)
          const body = new TextEncoder().encode(options.text ?? NPM_BODY)
          const bytes = options.bytes ?? body
          const headers = {
            get: (n: string): string | null => {
              const lower = n.toLowerCase()
              if (lower === 'content-type') return 'application/json'
              return null
            },
          }
          return {
            status: 200,
            ok: true,
            url: req.url,
            headers,
            bytes: async () => bytes,
            text: async () => new TextDecoder().decode(body),
          }
        },
        close: async () => {
          closes.push(1)
        },
      }
      return transport
    },
  }
}

describe('search fingerprint wiring [AC5]', () => {
  it('the direct JSON provider runs through the impersonating transport and reports the aligned browser identity', async () => {
    const requests: TransportRequest[] = []
    const closes: number[] = []
    const world = makeWorld({ fingerprint: fakePort({ requests, closes }) })
    const out = await world.svc.search(input({ provider: 'npm', query: 'vite', fingerprint: 'chrome_149' }))
    expect(out.outcome).toBe('success')
    expect(out.results[0]?.title).toBe('vite')
    expect(out.results[0]?.url).toBe('https://www.npmjs.com/package/vite')
    expect(out.fingerprint).toEqual({ profile: 'chrome_149', browser: 'profile-aligned' })
    expect(requests).toHaveLength(1)
    expect(requests[0]?.url).toContain('registry.npmjs.org/-/v1/search?text=vite')
    expect(requests[0]?.headers).toMatchObject({ Accept: 'application/json' })
    expect(requests[0]?.headers?.['User-Agent']).toBeUndefined()
    expect(closes).toHaveLength(1)
    expect(world.core.opened).toHaveLength(1)
    expect(world.core.pages[0]?.disposed).toBe(1)
  })

  it('a non-Chromium profile is used for the transport but reported as chrome-native on the browser leg', async () => {
    const requests: TransportRequest[] = []
    const world = makeWorld({ fingerprint: fakePort({ profile: FIREFOX, requests }) })
    const out = await world.svc.search(input({ provider: 'npm', query: 'vite', fingerprint: 'firefox_151' }))
    expect(out.outcome).toBe('success')
    expect(out.fingerprint).toEqual({ profile: 'firefox_151', browser: 'chrome-native' })
    expect(requests[0]?.url).toContain('registry.npmjs.org')
  })

  it('an unknown profile is a typed usage error before any Chrome work or transport creation', async () => {
    const created = vi.fn()
    const world = makeWorld({
      fingerprint: {
        resolve: async (name: string) => {
          throw fingerprint.fingerprintError('FINGERPRINT_PROFILE_UNKNOWN', `unknown fingerprint profile "${name}"`)
        },
        create: created,
      },
    })
    const err = await world.svc.search(input({ provider: 'npm', query: 'vite', fingerprint: 'nope_99' })).catch((e: unknown) => e)
    expect(err).toMatchObject({ code: 'SEARCH_FAILED', detail: { reason: 'fingerprint-unknown', fingerprint: 'nope_99' } })
    expect(world.core.ensured).toBe(0)
    expect(world.core.opened).toEqual([])
    expect(created).not.toHaveBeenCalled()
  })

  it('an empty fingerprint value is a typed usage error', async () => {
    const world = makeWorld()
    const err = await world.svc.search(input({ provider: 'npm', query: 'vite', fingerprint: '   ' })).catch((e: unknown) => e)
    expect(err).toMatchObject({ code: 'SEARCH_FAILED', detail: { reason: 'invalid-option', field: 'fingerprint' } })
  })

  it('the fetch provider PDF fallback sends the validated IP pin through the impersonating transport', async () => {
    const requests: TransportRequest[] = []
    const closes: number[] = []
    const clock = { t: 0 }
    const pdfBytes = new TextEncoder().encode('%PDF-1.4 fake body')
    const handlers = new Map<string, Array<(p: Record<string, unknown>) => void>>()
    const emit = (method: string, params: Record<string, unknown>): void => {
      for (const h of handlers.get(method) ?? []) h(params)
    }
    const session: FetchSession = {
      connect: async () => undefined,
      on: (method, handler) => {
        handlers.set(method, [...(handlers.get(method) ?? []), handler])
        return () => handlers.set(method, (handlers.get(method) ?? []).filter((h) => h !== handler))
      },
      close: () => undefined,
      send: (async (method: string) => {
        if (method === 'DOM.getDocument') return { root: { nodeId: 1 } }
        if (method === 'DOM.getOuterHTML') return { outerHTML: '<html></html>' }
        if (method === 'Network.getResponseBody') throw new Error('PDF streamed by the plugin')
        return {}
      }) as FetchSession['send'],
    }
    const world = makeWorld({
      fingerprint: fakePort({ requests, closes, bytes: pdfBytes }),
      now: () => clock.t,
      sleep: async (ms) => {
        clock.t += Math.max(ms, 100_000)
      },
      fetch: {
        newSession: () => session,
        settle: async (_session, opts) => {
          emit('Network.responseReceived', {
            type: 'Document',
            requestId: 'req1',
            response: { url: opts.navigate, status: 200, mimeType: 'application/pdf' },
          })
          return { signal: 'networkIdle', settled: true, tookMs: 10 }
        },
        resolveHost: async () => ['93.184.216.34'],
        checkBans: () => null,
        extractPdf: async () => ({ pages: 1, extractedPages: 1, text: 'pdf text' }),
      } satisfies Partial<FetchDeps>,
    })
    const out = await world.svc.search(input({ provider: 'fetch', query: 'https://example.com/doc.pdf', fingerprint: 'chrome_149', content: 'full' }))
    expect(out.outcome).toBe('success')
    expect(out.content).toContain('pdf text')
    expect(out.fingerprint).toEqual({ profile: 'chrome_149', browser: 'profile-aligned' })
    expect(requests).toHaveLength(1)
    expect(requests[0]).toMatchObject({
      url: 'https://example.com/doc.pdf',
      redirect: 'manual',
      resolve: { 'example.com': '93.184.216.34' },
      timeoutMs: 30_000,
    })
    expect(requests[0]?.headers).toMatchObject({ Accept: 'application/pdf,*/*' })
    expect(requests[0]?.headers?.['User-Agent']).toBeUndefined()
    expect(closes).toHaveLength(1)
  })

  it('the fetch provider aligns Chrome\'s identity with a Chromium profile before navigating', async () => {
    const applied: Array<{ session: unknown; profile: fingerprint.FingerprintProfile }> = []
    const clock = { t: 0 }
    const world = makeWorld({
      fingerprint: fakePort(),
      now: () => clock.t,
      sleep: async () => undefined,
      fetch: {
        applyChromeIdentity: async (session, profile) => {
          applied.push({ session, profile })
          return { identity: 'profile-aligned' }
        },
        newSession: () =>
          ({
            connect: async () => undefined,
            on: () => () => undefined,
            close: () => undefined,
            send: (async (method: string) => {
              if (method === 'DOM.getDocument') return { root: { nodeId: 1 } }
              if (method === 'DOM.getOuterHTML') return { outerHTML: '<html><head><title>t</title></head><body>hello</body></html>' }
              return {}
            }) as FetchSession['send'],
          }) as unknown as FetchSession,
        settle: async (_session, opts) => {
          return { signal: 'networkIdle', settled: true, tookMs: 10, ...opts }
        },
        resolveHost: async () => ['93.184.216.34'],
        checkBans: () => null,
        toMarkdown: async () => ({ markdown: 'hello world', via: 'fallback' as const, truncated: false }),
      } satisfies Partial<FetchDeps>,
    })
    const out = await world.svc.search(input({ provider: 'fetch', query: 'https://example.com/page', fingerprint: 'chrome_149' }))
    expect(out.outcome).not.toBe('error')
    expect(applied).toHaveLength(1)
    expect(applied[0]?.profile).toEqual(CHROME)
  })

  it('with no fingerprint the selected transport is never created and the output carries no fingerprint report', async () => {
    const created = vi.fn()
    const world = makeWorld({
      fingerprint: {
        resolve: async () => CHROME,
        create: created,
      },
      engine: {
        fetchImpl: (async () => ({ status: 200, ok: true, url: 'https://registry.npmjs.org/-/v1/search?text=vite', headers: { get: () => 'application/json' }, text: async () => NPM_BODY }) as unknown as Response) as typeof fetch,
      },
    })
    const out = await world.svc.search(input({ provider: 'npm', query: 'vite' }))
    expect(out.outcome).toBe('success')
    expect(out.results[0]?.title).toBe('vite')
    expect(out.fingerprint).toBeUndefined()
    expect(created).not.toHaveBeenCalled()
  })
})

describe('Chrome identity alignment on the DOM strategy [AC4]', () => {
  it('sends Emulation.setUserAgentOverride before Page.navigate for a Chromium profile', async () => {
    const page = new FakePage({ html: fixture('ddg-results.html') })
    const clock = makeClock([])
    const ddg = { ...(await import('../../../src/lib/providers.js')).getProvider('duckduckgo') }
    const r = await domSearch(page, ddg, 'tree-sitter', 30000, { ...makeDeps({ clock }), profile: CHROME })
    expect(r.outcome).toBe('success')
    const methods = page.methods()
    const overrideAt = methods.indexOf('Emulation.setUserAgentOverride')
    const navAt = methods.indexOf('Page.navigate')
    expect(overrideAt).toBeGreaterThanOrEqual(0)
    expect(navAt).toBeGreaterThan(overrideAt)
    const override = page.calls.find((c) => c.method === 'Emulation.setUserAgentOverride')
    expect(override?.params).toMatchObject({ userAgent: CHROME.userAgent, platform: 'MacIntel' })
  })

  it('does not override Chrome for a non-Chromium profile', async () => {
    const page = new FakePage({ html: fixture('ddg-results.html') })
    const clock = makeClock([])
    const ddg = { ...(await import('../../../src/lib/providers.js')).getProvider('duckduckgo') }
    await domSearch(page, ddg, 'tree-sitter', 30000, { ...makeDeps({ clock }), profile: FIREFOX })
    expect(page.methods()).not.toContain('Emulation.setUserAgentOverride')
  })
})
