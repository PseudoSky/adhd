/**
 * @adhd/stealth-core-browser — src/lib/fingerprint/transport.ts
 *
 * The impersonating HTTP transport: every request is sent through the native
 * engine (`wreq-js`, Rust `wreq` over BoringSSL) with the preset profile's TLS
 * ClientHello (JA3/JA4), HTTP/2 SETTINGS/pseudo-header order and default
 * headers, so a non-browser fetch no longer leaks Node's OpenSSL fingerprint.
 *
 * Each call resolves the profile (aliases accepted), validates the operating
 * system and forwards the request options the engine understands. The engine
 * is loaded lazily through `loadFingerprintEngine`, never at module load.
 */

import { fingerprintError } from './errors.js'
import { loadFingerprintEngine, resolveProfile } from './profiles.js'
import type {
  CreateFingerprintTransportOptions,
  FingerprintHeaders,
  FingerprintHttp2Overrides,
  FingerprintProfile,
  FingerprintRequest,
  FingerprintResponse,
  FingerprintTlsOverrides,
  FingerprintTransport,
} from './types.js'

/** The structural slice of the engine response this module reads. */
interface EngineResponse {
  readonly status: number
  readonly ok: boolean
  readonly url: string
  readonly contentLength: number | null
  readonly headers: { get(name: string): string | null }
  readonly body: ReaderBody | null
  arrayBuffer(): Promise<ArrayBuffer>
}

interface ReaderBody {
  getReader(): {
    read(): Promise<{ done: boolean; value?: Uint8Array }>
    cancel(reason?: unknown): Promise<void>
    releaseLock(): void
  }
}

function abortReasonOf(signal: AbortSignal | undefined): unknown {
  return signal?.aborted === true ? (signal as { reason?: unknown }).reason : undefined
}

function errorText(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause)
}

function isTimeout(signal: AbortSignal | undefined, message: string): boolean {
  const reason = abortReasonOf(signal)
  if (reason !== undefined && typeof reason === 'object' && reason !== null && (reason as { name?: unknown }).name === 'TimeoutError') return true
  return /\btimed out\b|\btimeout\b/i.test(message)
}

async function cancelQuietly(stream: ReaderBody | null): Promise<void> {
  if (!stream) return
  try {
    await stream.getReader().cancel()
  } catch {
    /* best effort */
  }
}

/** Read the response body, failing with FINGERPRINT_FAILED when it exceeds `maxBytes`. */
async function readBytes(raw: EngineResponse, url: string, maxBytes?: number): Promise<Uint8Array> {
  if (maxBytes === undefined) return new Uint8Array(await raw.arrayBuffer())
  const tooLarge = (): Error =>
    fingerprintError('FINGERPRINT_FAILED', `the response body from ${url} is larger than ${maxBytes} bytes`, {
      detail: { reason: 'body-too-large', url, maxBytes },
    })
  if (raw.contentLength !== null && raw.contentLength > maxBytes) {
    await cancelQuietly(raw.body)
    throw tooLarge()
  }
  const stream = raw.body
  if (!stream) return new Uint8Array(0)
  const reader = stream.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value) continue
      total += value.byteLength
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined)
        throw tooLarge()
      }
      chunks.push(value)
    }
  } finally {
    try {
      reader.releaseLock()
    } catch {
      /* the reader was already released by cancel */
    }
  }
  if (chunks.length === 1 && chunks[0]) return chunks[0]
  const out = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.byteLength
  }
  return out
}

function toResponse(raw: EngineResponse, url: string): FingerprintResponse {
  const headers: FingerprintHeaders = { get: (name) => raw.headers.get(name) }
  return {
    status: raw.status,
    ok: raw.ok,
    url: raw.url || url,
    headers,
    bytes: (maxBytes) => readBytes(raw, url, maxBytes),
    text: async () => new TextDecoder().decode(await readBytes(raw, url)),
  }
}

function engineEmulation(tls: FingerprintTlsOverrides | undefined, http2: FingerprintHttp2Overrides | undefined): Record<string, unknown> | undefined {
  if (!tls && !http2) return undefined
  const emulation: Record<string, unknown> = {}
  if (tls) emulation['tlsOptions'] = tls
  if (http2) emulation['http2Options'] = http2
  return emulation
}

/**
 * Create an impersonating transport for one profile. The profile is resolved
 * eagerly (an unknown name fails here with FINGERPRINT_PROFILE_UNKNOWN).
 */
export async function createFingerprintTransport(options: CreateFingerprintTransportOptions = {}): Promise<FingerprintTransport> {
  const wreq = await loadFingerprintEngine()
  const profile: FingerprintProfile = await resolveProfile(options.profile ?? 'chrome', { os: options.os })
  const emulation = engineEmulation(options.tls, options.http2)
  let closed = false

  const transport: FingerprintTransport = {
    profile,
    async request(request: FingerprintRequest): Promise<FingerprintResponse> {
      if (closed) {
        throw fingerprintError('FINGERPRINT_FAILED', 'the fingerprint transport is closed', { detail: { reason: 'closed' } })
      }
      const timeout = request.timeoutMs ?? options.timeoutMs
      try {
        const raw = (await wreq.fetch(request.url, {
          browser: profile.id as never,
          os: profile.os as never,
          method: request.method,
          headers: request.headers,
          body: request.body,
          redirect: request.redirect ?? 'follow',
          ...(request.resolve !== undefined ? { resolve: request.resolve } : {}),
          ...(timeout !== undefined ? { timeout } : {}),
          ...(request.signal !== undefined ? { signal: request.signal } : {}),
          ...(options.proxy !== undefined ? { proxy: options.proxy } : {}),
          ...(options.insecure !== undefined ? { insecure: options.insecure } : {}),
          ...(request.defaultHeaders === false ? { disableDefaultHeaders: true } : {}),
          ...(emulation !== undefined ? { emulation } : {}),
        })) as unknown as EngineResponse
        return toResponse(raw, request.url)
      } catch (cause) {
        const message = errorText(cause)
        let reason: 'timeout' | 'aborted' | 'request-failed' = 'request-failed'
        if (isTimeout(request.signal, message)) reason = 'timeout'
        else if (request.signal?.aborted === true) reason = 'aborted'
        throw fingerprintError('FINGERPRINT_FAILED', `the fingerprint transport request to ${request.url} failed: ${message}`, {
          cause,
          detail: { reason, url: request.url, profile: profile.id },
        })
      }
    },
    async close(): Promise<void> {
      closed = true
    },
  }
  return transport
}
