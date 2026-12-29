/**
 * @adhd/stealth-core-browser — src/lib/fingerprint/types.ts
 *
 * Public types of the TLS/HTTP fingerprint impersonation namespace: the
 * resolved profile, the request/response shape of the impersonating transport
 * and the Chrome identity-alignment result.
 */

/** An operating system the impersonation engine can emulate. */
export type FingerprintOs = 'windows' | 'macos' | 'linux' | 'android' | 'ios'

/** A profile name: a family alias (`chrome`, `firefox`, `safari`) or a concrete version (`chrome_149`, `firefox_151`). */
export type FingerprintProfileName = string

/** Browser family of a profile. */
export type FingerprintFamily = 'chromium' | 'firefox' | 'safari' | 'okhttp' | 'other'

/** The resolved identity of a fingerprint profile. */
export interface FingerprintProfile {
  /** Concrete profile id, e.g. `chrome_149`. */
  id: string
  /** Browser family of the profile. */
  family: FingerprintFamily
  /** Emulated operating system. */
  os: FingerprintOs
  /** True when the profile's TLS/HTTP2 shape is Chromium's (`chrome`, `edge`, `opera`). */
  chromium: boolean
  /** The User-Agent string the profile sends. */
  userAgent: string
  /** The profile's HTTP headers on the wire (user-agent, sec-ch-ua*, accept*, ...). */
  headers: Record<string, string>
}

/** Options of `fingerprint.resolveProfile`. */
export interface ResolveProfileOptions {
  /** Operating system to emulate (default `macos`). */
  os?: FingerprintOs
}

/** The profile names the engine accepts. */
export interface FingerprintProfiles {
  /** Family aliases, each resolving to the newest profile in its family. */
  aliases: string[]
  /** Concrete browser profile ids. */
  profiles: string[]
  /** Operating systems the engine can emulate. */
  operatingSystems: string[]
}

/** ALPN/ALPS protocol names in a custom TLS override. */
export type FingerprintAlpn = 'HTTP1' | 'HTTP2' | 'HTTP3'

/** TLS version names in a custom TLS override. */
export type FingerprintTlsVersion = '1.0' | '1.1' | '1.2' | '1.3'

/** HTTP/2 SETTINGS identifiers in a custom HTTP/2 override. */
export type FingerprintHttp2Setting =
  | 'HeaderTableSize'
  | 'EnablePush'
  | 'MaxConcurrentStreams'
  | 'InitialWindowSize'
  | 'MaxFrameSize'
  | 'MaxHeaderListSize'
  | 'EnableConnectProtocol'
  | 'NoRfc7540Priorities'

/** HTTP/2 pseudo-header identifiers in a custom HTTP/2 override. */
export type FingerprintHttp2PseudoHeader = 'Method' | 'Scheme' | 'Authority' | 'Path' | 'Protocol'

/** Custom TLS handshake overrides layered on a preset profile. */
export interface FingerprintTlsOverrides {
  alpnProtocols?: FingerprintAlpn[]
  alpsProtocols?: FingerprintAlpn[]
  minTlsVersion?: FingerprintTlsVersion
  maxTlsVersion?: FingerprintTlsVersion
  greaseEnabled?: boolean
  permuteExtensions?: boolean
  extensionPermutation?: number[]
  cipherList?: string
  curvesList?: string
  sigalgsList?: string
  certificateCompressionAlgorithms?: Array<'zlib' | 'brotli' | 'zstd'>
  recordSizeLimit?: number
  enableEchGrease?: boolean
  sessionTicket?: boolean
  preSharedKey?: boolean
  pskDheKe?: boolean
  pskSkipSessionTicket?: boolean
  enableOcspStapling?: boolean
  enableSignedCertTimestamps?: boolean
  renegotiation?: boolean
  delegatedCredentials?: string
  preserveTls13CipherList?: boolean
  aesHwOverride?: boolean
  randomAesHwOverride?: boolean
}

/** Custom HTTP/2 frame overrides layered on a preset profile. */
export interface FingerprintHttp2Overrides {
  adaptiveWindow?: boolean
  initialStreamId?: number
  initialConnectionWindowSize?: number
  initialWindowSize?: number
  initialMaxSendStreams?: number
  maxFrameSize?: number
  maxConcurrentStreams?: number
  maxHeaderListSize?: number
  enablePush?: boolean
  headerTableSize?: number
  enableConnectProtocol?: boolean
  noRfc7540Priorities?: boolean
  settingsOrder?: FingerprintHttp2Setting[]
  headersPseudoOrder?: FingerprintHttp2PseudoHeader[]
}

/** Options of `fingerprint.createFingerprintTransport`. */
export interface CreateFingerprintTransportOptions {
  /** Profile alias or concrete id to impersonate (default `chrome`). */
  profile?: FingerprintProfileName
  /** Operating system to emulate (default `macos`). */
  os?: FingerprintOs
  /** Proxy URL every request is routed through (`http://`, `https://`, `socks5://`). */
  proxy?: string
  /** Default request timeout in milliseconds (default 30000). */
  timeoutMs?: number
  /** Disable HTTPS certificate verification (self-signed test endpoints only). */
  insecure?: boolean
  /** Custom TLS overrides layered on the preset profile. */
  tls?: FingerprintTlsOverrides
  /** Custom HTTP/2 overrides layered on the preset profile. */
  http2?: FingerprintHttp2Overrides
}

/** One request sent through the impersonating transport. */
export interface FingerprintRequest {
  /** Absolute URL to request. */
  url: string
  /** HTTP method (default `GET`). */
  method?: string
  /** Extra request headers; the profile's default headers are added unless `defaultHeaders` is false. */
  headers?: Record<string, string>
  /** Request body. */
  body?: string | Uint8Array
  /** Redirect policy (default `follow`). */
  redirect?: 'follow' | 'manual' | 'error'
  /** Per-request DNS overrides: hostname -> address or addresses (for an IP pin). */
  resolve?: Record<string, string | string[]>
  /** Per-request timeout in milliseconds; overrides the transport timeout. */
  timeoutMs?: number
  /** Abort signal. */
  signal?: AbortSignal
  /** Send the profile's default headers (default true). */
  defaultHeaders?: boolean
}

/** Response headers of the impersonating transport. */
export interface FingerprintHeaders {
  /** Case-insensitive header lookup; `null` when absent. */
  get(name: string): string | null
}

/** One response of the impersonating transport. The body is single-use, like a `fetch` Response. */
export interface FingerprintResponse {
  /** HTTP status code. */
  readonly status: number
  /** True for a 2xx status. */
  readonly ok: boolean
  /** The final URL (after redirects when `redirect: 'follow'`). */
  readonly url: string
  /** Response headers. */
  readonly headers: FingerprintHeaders
  /** Read the body; with `maxBytes`, an oversized body fails with `FINGERPRINT_FAILED` (`body-too-large`). */
  bytes(maxBytes?: number): Promise<Uint8Array>
  /** Read the body as UTF-8 text. */
  text(): Promise<string>
}

/** The impersonating transport: one resolved profile, one `request` entry, one `close`. */
export interface FingerprintTransport {
  /** The resolved profile this transport impersonates. */
  readonly profile: FingerprintProfile
  /** Send one request with the profile's TLS/HTTP2 fingerprint and default headers. */
  request(request: FingerprintRequest): Promise<FingerprintResponse>
  /** Release the transport. Idempotent. */
  close(): Promise<void>
}

/** The minimal CDP session slice `applyFingerprintToChrome` needs. */
export interface ChromeSessionPort {
  /** Send one CDP command. */
  send(method: string, params?: Record<string, unknown>): Promise<unknown>
}

/** The result of aligning Chrome's identity with a fingerprint profile. */
export interface ChromeIdentityResult {
  /**
   * `profile-aligned`: Chrome's UA and client hints were overridden to the profile (Chromium-family
   * profiles); `chrome-native`: Chrome kept its own identity (a non-Chromium profile cannot be
   * reproduced inside Chrome's native TLS handshake).
   */
  identity: 'profile-aligned' | 'chrome-native'
  /** Why Chrome kept its own identity. */
  reason?: 'non-chromium-profile'
}
