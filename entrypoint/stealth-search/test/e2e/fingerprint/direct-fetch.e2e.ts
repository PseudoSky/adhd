/**
 * guards: the stealth-search direct JSON path falls back to Node's TLS fingerprint, drops the selected profile's headers, or reports the wrong browser identity.
 * tier: P
 * gap: This cannot be observed at tier S because the unit lane forbids real sockets; the proof that the search path really sends the selected TLS ClientHello (JA3/JA4) and profile User-Agent needs a real handshake captured on a loopback TLS server, which exists only at tier P. Live third-party provider WAF responses and the Chrome browser leg stay unobserved.
 * cites: f76bd47d [AC5] [AC2]
 * plan: AC5 search wiring direct fetch + PDF fallback + Chrome leg; AC2 real ClientHello JA4/JA3 capture vs Node-TLS negative control
 * teeth: red: the JA4 and header assertions fail if the search path stops routing the direct fetch through the real impersonating transport, and the fingerprint report fails if the output metadata is dropped.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createServer as createHttpsServer, type Server as HttpsServer } from 'node:https'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { trackClientHellos } from 'read-tls-client-hello'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { fingerprint } from '@adhd/stealth-core-browser'
import { PROVIDERS } from '../../../src/lib/providers.js'
import { createSearchService } from '../../../src/lib/search.js'
import type { ProviderConfig } from '../../../src/lib/types.js'
import { makeFakeCore } from '../../helpers/verbs/harness.js'

const here = dirname(fileURLToPath(import.meta.url))
const repoRoot = join(here, '..', '..', '..', '..', '..')
const scratchRoot = join(repoRoot, 'tmp', 'stealth-search')
const keysPath = join(here, '..', '..', 'fixtures', 'tls', 'keys.json')
const testKeys = JSON.parse(readFileSync(keysPath, 'utf8')) as { key: string; cert: string }
const pem = (base64: string): string => Buffer.from(base64, 'base64').toString('utf8')

const CHROME_JA4 = 't13d1516h2_8daaf6152771_d8a2da3f94cd'
const FIREFOX_JA4 = 't13d1717h2_5b57614c22b0_3cbfd9057e0d'

interface Captured {
  ja4: string
  ja3: string
  headers: Record<string, string | string[] | undefined>
}

let server: HttpsServer
let port: number
let captured: Captured[] = []
const helloBySocket = new WeakMap<object, { ja3: string; ja4: string }>()

beforeAll(async () => {
  server = createHttpsServer({ key: pem(testKeys.key), cert: pem(testKeys.cert) }, (req, res) => {
    const hello = helloBySocket.get(req.socket)
    if (hello) captured.push({ ...hello, headers: { ...req.headers } })
    const url = new URL(req.url ?? '/', 'https://localhost')
    if (url.pathname !== '/v1/search') {
      res.writeHead(404)
      res.end('not found')
      return
    }
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ items: [{ name: 'vite', href: 'https://www.npmjs.com/package/vite', desc: 'Next generation frontend tooling' }] }))
  })
  trackClientHellos(server as never)
  server.on('secureConnection', (socket) => {
    const hello = socket.tlsClientHello
    if (hello) helloBySocket.set(socket, { ja3: hello.ja3, ja4: hello.ja4 })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('no server address')
  port = address.port
})

afterAll(async () => {
  server.closeAllConnections()
  await new Promise<void>((resolve) => server.close(() => resolve()))
})

function provider(): ProviderConfig {
  return {
    id: 'npm',
    name: 'npm',
    qualifierExamples: [],
    url: (query) => `https://localhost:${port}/v1/search?q=${encodeURIComponent(query)}`,
    strategies: { primary: 'network' },
    network: {
      urlPattern: '/v1/search',
      parser: 'json',
      resultSelector: 'items',
      fields: { title: 'name', url: 'href', snippet: 'desc' },
      directFetch: true,
    },
    bans: [],
    retry: { maxAttempts: 1, baseDelayMs: 0, onCaptcha: 'abort', onRateLimit: 'abort', onTimeout: 'abort', onBan: 'abort' },
  }
}

async function service(): Promise<{ svc: ReturnType<typeof createSearchService>; dataDir: string; cleanup(): void }> {
  mkdirSync(scratchRoot, { recursive: true })
  const dataDir = mkdtempSync(join(scratchRoot, 'fingerprint-e2e-'))
  const core = makeFakeCore()
  const svc = createSearchService({
    config: { dataDir, sessionId: 'fingerprint-e2e' },
    deps: {
      core: core.core,
      providers: { ...PROVIDERS, npm: provider() } as never,
      fingerprint: {
        resolve: (name) => fingerprint.resolveProfile(name),
        create: (profile) => fingerprint.createFingerprintTransport({ profile: profile.id, os: profile.os, insecure: true }),
      },
    },
  })
  return {
    svc,
    dataDir,
    cleanup: () => {
      if (!dataDir.startsWith(scratchRoot + '/')) throw new Error(`refusing to remove ${dataDir} outside ${scratchRoot}`)
      rmSync(dataDir, { recursive: true, force: true })
    },
  }
}

describe('stealth-search direct JSON fetch through the impersonating transport [AC5] [AC2]', () => {
  it('sends the chrome_149 ClientHello and profile headers and returns the parsed result with the fingerprint report', async () => {
    captured = []
    const { svc, cleanup } = await service()
    try {
      const out = await svc.search({ provider: 'npm', query: 'vite', fingerprint: 'chrome_149' })
      expect(out.outcome).toBe('success')
      expect(out.results[0]).toMatchObject({ title: 'vite', url: 'https://www.npmjs.com/package/vite', snippet: 'Next generation frontend tooling' })
      expect(out.fingerprint).toEqual({ profile: 'chrome_149', browser: 'profile-aligned' })
      expect(captured).toHaveLength(1)
      expect(captured[0]?.ja4).toBe(CHROME_JA4)
      const ua = String(captured[0]?.headers['user-agent'])
      expect(ua).toContain('Chrome/149.0.0.0')
      expect(ua).not.toContain('stealth-search/0.1')
      expect(String(captured[0]?.headers['sec-ch-ua'])).toContain('Google Chrome')
      expect(captured[0]?.headers['accept']).toBe('application/json')
    } finally {
      cleanup()
    }
  })

  it('sends the firefox_151 ClientHello and reports chrome-native for the browser leg', async () => {
    captured = []
    const { svc, cleanup } = await service()
    try {
      const out = await svc.search({ provider: 'npm', query: 'vite', fingerprint: 'firefox_151' })
      expect(out.outcome).toBe('success')
      expect(out.fingerprint).toEqual({ profile: 'firefox_151', browser: 'chrome-native' })
      expect(captured).toHaveLength(1)
      expect(captured[0]?.ja4).toBe(FIREFOX_JA4)
      expect(String(captured[0]?.headers['user-agent'])).toContain('Firefox/151.0')
      expect(captured[0]?.headers['sec-ch-ua']).toBeUndefined()
    } finally {
      cleanup()
    }
  })
})
