/**
 * @adhd/stealth-search — src/lib/fetch/fingerprint.ts
 *
 * The two adapters that put the non-browser HTTP paths behind the core's
 * impersonating transport:
 *
 *   - `fingerprintFetch` shapes a `fingerprint.FingerprintTransport` as a subset of the
 *     global `fetch` used by the direct JSON-API search (`directFetchSearch`);
 *   - `fingerprintDirectFetch` shapes it as the pinned `DirectFetch` of the PDF
 *     fallback: the already validated address is passed as a per-request
 *     `resolve` override (the TLS handshake still uses the hostname), redirects
 *     are never followed (a 3xx returns status + Location), and the body is
 *     bounded by `maxBytes`.
 *
 * The caller's placeholder User-Agent (`stealth-search/0.1`, `FETCH_UA`) is
 * dropped so the profile's own User-Agent and client hints are the ones sent.
 */

import net from 'node:net'
import { fingerprint } from '@adhd/stealth-core-browser'
import type { DirectFetch, DirectResponse } from './pinned.js'

/** Flatten a `HeadersInit` to a plain record of string values. */
function headerRecord(init: HeadersInit | undefined): Record<string, string> {
  const out: Record<string, string> = {}
  if (init === undefined || init === null) return out
  if (Array.isArray(init)) {
    for (const [name, value] of init) out[name] = String(value)
    return out
  }
  if (typeof (init as { forEach?: unknown }).forEach === 'function') {
    ;(init as Headers).forEach((value, name) => {
      out[name] = value
    })
    return out
  }
  for (const [name, value] of Object.entries(init as Record<string, string>)) {
    if (value !== undefined) out[name] = String(value)
  }
  return out
}

/** Caller headers without a User-Agent: the profiles's own UA/client hints must be the identity sent. */
function withoutUserAgent(headers: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [name, value] of Object.entries(headers)) {
    if (name.toLowerCase() !== 'user-agent') out[name] = value
  }
  return out
}

function bodyOf(body: BodyInit | null | undefined): string | Uint8Array | undefined {
  if (body === undefined || body === null) return undefined
  if (typeof body === 'string') return body
  if (body instanceof Uint8Array) return body
  if (body instanceof URLSearchParams) return body.toString()
  if (body instanceof ArrayBuffer) return new Uint8Array(body)
  if (ArrayBuffer.isView(body)) return new Uint8Array(body.buffer, body.byteOffset, body.byteLength)
  return undefined
}

function requestUrl(input: RequestInfo | URL): string {
  if (typeof input === 'string') return input
  if (input instanceof URL) return input.toString()
  return input.url
}

/** A `fetch`-shaped view of an impersonating transport, for the direct JSON-API search. */
export function fingerprintFetch(transport: fingerprint.FingerprintTransport): typeof fetch {
  const send = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    let redirect: 'follow' | 'manual' | 'error' = 'follow'
    if (init?.redirect === 'manual') redirect = 'manual'
    else if (init?.redirect === 'error') redirect = 'error'
    const res = await transport.request({
      url: requestUrl(input),
      method: init?.method,
      headers: withoutUserAgent(headerRecord(init?.headers)),
      body: bodyOf(init?.body),
      redirect,
      ...(init?.signal !== undefined && init.signal !== null ? { signal: init.signal } : {}),
    })
    const headers = { get: (name: string) => res.headers.get(name) }
    return {
      status: res.status,
      ok: res.ok,
      statusText: '',
      url: res.url,
      headers,
      text: () => res.text(),
      json: async () => JSON.parse(await res.text()) as unknown,
      arrayBuffer: async () => {
        const bytes = await res.bytes()
        return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)
      },
    } as unknown as Response
  }
  return send as typeof fetch
}

/** The pinned direct-fetch collaborator of the PDF fallback over an impersonating transport. */
export function fingerprintDirectFetch(transport: fingerprint.FingerprintTransport): DirectFetch {
  return async (url, address, opts): Promise<DirectResponse> => {
    const host = new URL(url).hostname.replace(/^\[|\]$/g, '')
    const resolve = net.isIP(host) === 0 ? { [host]: address } : undefined
    const res = await transport.request({
      url,
      headers: withoutUserAgent(opts.headers),
      redirect: 'manual',
      ...(resolve !== undefined ? { resolve } : {}),
      timeoutMs: opts.timeoutMs,
    })
    const location = res.headers.get('location')
    if (res.status >= 300 && res.status < 400) return { status: res.status, location, body: new Uint8Array(0) }
    return { status: res.status, location, body: await res.bytes(opts.maxBytes) }
  }
}
