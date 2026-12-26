/**
 * guards: the impersonating transport sends Node's own TLS/HTTP fingerprint instead of the selected profile's, skips the IP pin, follows a redirect, overflows the body cap, or loses the profile headers.
 * tier: P
 * gap: This cannot be observed at tier S because the unit lane forbids real sockets; the only proof of JA3/JA4, pinning and redirect behaviour is a real TLS handshake captured on a loopback socket, which exists only at tier P. The live third-party sites and a browser-leg TLS re-origination proxy stay unobserved.
 * cites: f76bd47d [AC2] [AC3]
 * plan: AC2 real ClientHello JA4/JA3 capture vs Node-TLS negative control; AC3 pinned address + manual redirect
 * teeth: red: the exact JA4 values and the negative control fail if the engine falls back to Node's OpenSSL handshake, and the resolve/redirect assertions fail if the request options are dropped.
 */
import { readFileSync } from 'node:fs'
import { request as httpsRequest, createServer as createHttpsServer, type Server as HttpsServer } from 'node:https'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { trackClientHellos, isGREASE } from 'read-tls-client-hello'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { fingerprint } from '../../../src/index.js'

const keysPath = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'fixtures', 'tls', 'keys.json')
const testKeys = JSON.parse(readFileSync(keysPath, 'utf8')) as { key: string; cert: string }
const pem = (base64: string): string => Buffer.from(base64, 'base64').toString('utf8')

interface CapturedHello {
  path: string
  ja3: string
  ja4: string
  extensions: number[]
  headers: Record<string, string | string[] | undefined>
}

interface CaptureServer {
  port: number
  hellos: CapturedHello[]
  server: HttpsServer
  close(): Promise<void>
}

async function startCaptureServer(): Promise<CaptureServer> {
  const hellos: CapturedHello[] = []
  const helloBySocket = new WeakMap<object, { ja3: string; ja4: string; extensions: number[] }>()
  const server = createHttpsServer({ key: pem(testKeys.key), cert: pem(testKeys.cert) }, (req, res) => {
    const hello = helloBySocket.get(req.socket)
    const path = req.url ?? ''
    if (hello) hellos.push({ path, ...hello, headers: { ...req.headers } })
    if (path === '/r') {
      res.writeHead(302, { location: '/done' })
      res.end()
      return
    }
    if (path === '/big') {
      res.writeHead(200, { 'content-type': 'application/octet-stream' })
      res.end(Buffer.alloc(64 * 1024, 0x41))
      return
    }
    if (path === '/slow') return
    if (path === '/json') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end('{"ok":true}')
      return
    }
    res.writeHead(200, { 'content-type': 'text/plain' })
    res.end('ok')
  })
  trackClientHellos(server as never)
  server.on('secureConnection', (socket) => {
    const hello = socket.tlsClientHello
    if (hello) helloBySocket.set(socket, { ja3: hello.ja3, ja4: hello.ja4, extensions: hello.extensions.map((e) => e.id) })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('no server address')
  return {
    port: address.port,
    hellos,
    server,
    close: async () => {
      server.closeAllConnections()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
}

const CHROME_JA4 = 't13d1516h2_8daaf6152771_d8a2da3f94cd'
const FIREFOX_JA4 = 't13d1717h2_5b57614c22b0_3cbfd9057e0d'
const SAFARI_JA4 = 't13d2014h2_a09f3c656075_14788d8d241b'

let server: CaptureServer
const transports: Array<fingerprint.FingerprintTransport> = []

beforeAll(async () => {
  server = await startCaptureServer()
})
afterAll(async () => {
  await server.close()
})
afterEach(async () => {
  await Promise.all(transports.splice(0).map((t) => t.close()))
})

async function transport(options: fingerprint.CreateFingerprintTransportOptions): Promise<fingerprint.FingerprintTransport> {
  const t = await fingerprint.createFingerprintTransport({ insecure: true, ...options })
  transports.push(t)
  return t
}

function helloFor(path: string): CapturedHello {
  const hit = server.hellos.find((h) => h.path === path)
  if (!hit) throw new Error(`no captured ClientHello for ${path}`)
  return hit
}

/** Capture a Node `https` handshake on the same server as the negative control. */
async function nodeTlsHello(): Promise<CapturedHello> {
  await new Promise<void>((resolve, reject) => {
    const req = httpsRequest({ host: '127.0.0.1', port: server.port, path: '/node-control', rejectUnauthorized: false, agent: false }, (res) => {
      res.resume()
      res.on('end', () => resolve())
    })
    req.on('error', reject)
    req.end()
  })
  return helloFor('/node-control')
}

describe('impersonated ClientHello (JA3/JA4) over a real socket [AC2]', () => {
  it('chrome_149 emits the pinned Chrome JA4 with GREASE, differs from Node TLS, and sends its profile headers', async () => {
    // Negative control first: Node's own OpenSSL handshake on the same server.
    await new Promise<void>((resolve, reject) => {
      const req = httpsRequest({ host: '127.0.0.1', port: server.port, path: '/control', rejectUnauthorized: false, agent: false }, (res) => {
        res.resume()
        res.on('end', () => resolve())
      })
      req.on('error', reject)
      req.end()
    })
    const nodeHello = helloFor('/control')

    const chrome = await transport({ profile: 'chrome_149' })
    const res = await chrome.request({ url: `https://localhost:${server.port}/` })
    expect(res.status).toBe(200)
    expect(await res.text()).toBe('ok')

    const hello = helloFor('/')
    expect(hello.ja4).toBe(CHROME_JA4)
    expect(hello.ja4).not.toBe(nodeHello.ja4)
    expect(hello.ja3).not.toBe(nodeHello.ja3)
    expect(hello.extensions.some((id) => isGREASE(id))).toBe(true)
    expect(hello.headers['user-agent']).toBe(chrome.profile.userAgent)
    expect(String(hello.headers['sec-ch-ua'])).toContain('Google Chrome')
    expect(hello.headers['sec-ch-ua-platform']).toBe('"macOS"')
    expect(hello.headers['accept-language']).toBe('en-US,en;q=0.9')
  })

  it('firefox_151 and safari_18 emit their pinned JA4 and their own user agents', async () => {
    const firefox = await transport({ profile: 'firefox_151' })
    const r1 = await firefox.request({ url: `https://localhost:${server.port}/json` })
    expect(r1.status).toBe(200)
    expect(await r1.text()).toBe('{"ok":true}')
    const fHello = helloFor('/json')
    expect(fHello.ja4).toBe(FIREFOX_JA4)
    expect(fHello.headers['user-agent']).toBe(firefox.profile.userAgent)
    expect(fHello.headers['user-agent']).toContain('Firefox/151.0')
    expect(fHello.headers['sec-ch-ua']).toBeUndefined()

    const safari = await transport({ profile: 'safari_18' })
    const r2 = await safari.request({ url: `https://localhost:${server.port}/safari` })
    expect(r2.status).toBe(200)
    const sHello = helloFor('/safari')
    expect(sHello.ja4).toBe(SAFARI_JA4)
    expect(sHello.headers['user-agent']).toBe(safari.profile.userAgent)
    expect(sHello.headers['user-agent']).toContain('Version/18.0 Safari')
  })

  it('every profile the engine lists emits a real non-Node JA3/JA4 and its User-Agent', async () => {
    const nodeHello = await nodeTlsHello()
    const { profiles } = await fingerprint.listProfiles()
    expect(profiles.length).toBeGreaterThan(100)
    const bad: string[] = []
    for (const profile of profiles) {
      const path = `/all/${encodeURIComponent(profile)}`
      const t = await transport({ profile, os: 'macos' })
      try {
        const res = await t.request({ url: `https://localhost:${server.port}${path}` })
        expect(res.status).toBe(200)
        await res.text()
      } finally {
        await t.close()
      }
      const hello = helloFor(path)
      if (hello.ja4 === nodeHello.ja4) bad.push(`${profile}: JA4 equals Node's`)
      if (hello.ja3 === nodeHello.ja3) bad.push(`${profile}: JA3 equals Node's`)
      if (!hello.headers['user-agent']) bad.push(`${profile}: no User-Agent`)
    }
    expect(bad).toEqual([])
  })

  it('a pinned host connects to the validated address and keeps the requested hostname', async () => {
    const t = await transport({ profile: 'chrome_149' })
    const res = await t.request({
      url: `https://pinned.test:${server.port}/pinned`,
      resolve: { 'pinned.test': '127.0.0.1' },
    })
    expect(res.status).toBe(200)
    expect(await res.text()).toBe('ok')
    const hello = helloFor('/pinned')
    expect(hello.ja4).toBe(CHROME_JA4)
    expect(hello.headers['host']).toBe(`pinned.test:${server.port}`)

    // Without the pin the reserved `.invalid` name does not resolve: the request fails typed.
    const err = await t.request({ url: `https://nonexistent.invalid:${server.port}/` }).catch((e: unknown) => e)
    expect(err).toMatchObject({ code: 'FINGERPRINT_FAILED', detail: { reason: 'request-failed' } })
  })

  it('redirect manual returns the 3xx with Location; follow reaches the target', async () => {
    const t = await transport({ profile: 'chrome_149' })
    const manual = await t.request({ url: `https://localhost:${server.port}/r`, redirect: 'manual' })
    expect(manual.status).toBe(302)
    expect(manual.headers.get('location')).toBe('/done')
    const followed = await t.request({ url: `https://localhost:${server.port}/r` })
    expect(followed.status).toBe(200)
    expect(await followed.text()).toBe('ok')
  })

  it('bytes(maxBytes) rejects an oversized body with body-too-large and returns a bounded body whole', async () => {
    const t = await transport({ profile: 'chrome_149' })
    const big = await t.request({ url: `https://localhost:${server.port}/big` })
    const err = await big.bytes(1024).catch((e: unknown) => e)
    expect(err).toMatchObject({ code: 'FINGERPRINT_FAILED', detail: { reason: 'body-too-large', maxBytes: 1024 } })

    const ok = await t.request({ url: `https://localhost:${server.port}/big` })
    const bytes = await ok.bytes(128 * 1024)
    expect(bytes.byteLength).toBe(64 * 1024)
  })

  it('a slow endpoint times out typed and a closed transport refuses requests', async () => {
    const t = await transport({ profile: 'chrome_149', timeoutMs: 250 })
    const err = await t.request({ url: `https://localhost:${server.port}/slow` }).catch((e: unknown) => e)
    expect(err).toMatchObject({ code: 'FINGERPRINT_FAILED', detail: { reason: 'timeout' } })

    const closed = await transport({ profile: 'chrome_149' })
    await closed.close()
    const closedErr = await closed.request({ url: `https://localhost:${server.port}/` }).catch((e: unknown) => e)
    expect(closedErr).toMatchObject({ code: 'FINGERPRINT_FAILED', detail: { reason: 'closed' } })
  })
})
