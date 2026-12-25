# TLS and HTTP fingerprint impersonation

`fingerprint` impersonates a browser's TLS ClientHello (JA3/JA4), HTTP/2 SETTINGS and pseudo-header order, and default HTTP headers on the library's non-browser HTTP requests. It exists for the requests that do **not** run through Chrome, where Node's OpenSSL handshake would otherwise be visible to the server.

The engine is [`wreq-js`](https://www.npmjs.com/package/wreq-js) (MIT; the Rust `wreq` client over BoringSSL, shipped as per-platform native prebuilds). It is loaded lazily on the first `fingerprint` call, so consumers that never use the namespace never load the native binding.

## What is spoofed and where

- **Non-browser HTTP requests** (`createFingerprintTransport`): the connection sends the profile's TLS ClientHello, HTTP/2 SETTINGS/pseudo-header order and default headers (`user-agent`, `sec-ch-ua*`, `accept*`, ...). The transport is a `fetch`-shaped request/response over the engine, with per-request `resolve` for an IP pin, `redirect: 'manual'` support, a body size cap and typed failures.
- **Chrome legs** (`applyFingerprintToChrome`): Chrome already sends its own native TLS handshake because it is launched without `--enable-automation`. For a **Chromium-family** profile (`chrome`, `edge`, `opera`) the function sets User-Agent, User-Agent Client Hints, Accept-Language and `navigator.platform` with CDP `Emulation.setUserAgentOverride` before navigation. For a **non-Chromium** profile (`firefox`, `safari`, `okhttp`) it leaves Chrome on its native identity (`chrome-native`): forcing a Firefox UA over Chrome's TLS fingerprint would be a mismatched pair. There is no TLS-terminating egress proxy; a non-Chromium browser-leg handshake is always Chrome's own.

## Profiles

A profile name is a family alias (`chrome`, `edge`, `firefox`, `firefox_private`, `firefox_android`, `okhttp`, `opera`, `safari`, `safari_ipad`, `safari_ios`) or a concrete id (`chrome_149`, `firefox_151`, `safari_18`, ...). `resolveProfile(name, { os })` resolves an alias to the newest concrete profile and returns the profile id, family, whether it is Chromium, the User-Agent and the profile's headers. The accepted names come from `listProfiles()`; the operating systems are `windows`, `macos` (default), `linux`, `android` and `ios`.

Chrome randomizes GREASE values and permutes extension order on every handshake, so a Chrome **JA3** hash differs from connection to connection; its **JA4** is stable. Firefox and Safari are stable in both.

## API

| Member | Purpose |
|---|---|
| `resolveProfile(name, options?)` | Resolve a profile alias or id to `FingerprintProfile`; unknown name or OS raises `FINGERPRINT_PROFILE_UNKNOWN` |
| `listProfiles()` | `{ aliases, profiles, operatingSystems }` the engine accepts |
| `createFingerprintTransport(options)` | Build a `FingerprintTransport` (`profile`, `request(request)`, `close()`); options: `profile`, `os`, `proxy`, `timeoutMs`, `insecure`, `tls`, `http2` |
| `applyFingerprintToChrome(session, profile)` | Align a Chrome page session with a Chromium profile; returns `{ identity: 'profile-aligned' }` or `{ identity: 'chrome-native', reason: 'non-chromium-profile' }` |
| `FingerprintError`, `FINGERPRINT_ERROR_CODES`, `fingerprintError`, `isFingerprintError` | Typed failures: `FINGERPRINT_UNAVAILABLE`, `FINGERPRINT_PROFILE_UNKNOWN`, `FINGERPRINT_FAILED` |
| `FINGERPRINT_ALIASES`, `FINGERPRINT_OS`, `familyOfProfile` | Catalog constants and the id-to-family mapping |

`FingerprintTransport.request` takes `{ url, method?, headers?, body?, redirect?, resolve?, timeoutMs?, signal?, defaultHeaders? }`. `resolve` maps a hostname to an address (or addresses) for a caller-validated pin; redirects with `redirect: 'manual'` are never followed and their `Location` is readable from the response headers. `response.bytes(maxBytes?)` throws `FINGERPRINT_FAILED` with `detail.reason: 'body-too-large'` when the body exceeds the cap. A request after `close()` fails with `detail.reason: 'closed'`; a timeout or abort fails with `detail.reason: 'timeout'` or `'aborted'`.

`tls` and `http2` override the preset for a custom fingerprint (`cipherList`, `curvesList`, `sigalgsList`, `extensionPermutation`, `greaseEnabled`, `alpnProtocols`, HTTP/2 `settingsOrder`, `headersPseudoOrder`, window and table sizes, ...).

## Verification

The e2e lane (`nx run stealth-core-browser:e2e`) captures real ClientHellos on a loopback TLS server and asserts the pinned JA4 of the profile, that it differs from Node's own `https` handshake on the same server, and the profile's request headers:

| Profile | JA4 |
|---|---|
| `chrome_149` | `t13d1516h2_8daaf6152771_d8a2da3f94cd` |
| `firefox_151` | `t13d1717h2_5b57614c22b0_3cbfd9057e0d` |
| `safari_18` | `t13d2014h2_a09f3c656075_14788d8d241b` |

The same lane proves the `resolve` pin reaches the validated address with the requested hostname, that `redirect: 'manual'` returns the 3xx and its `Location`, the body cap, timeout and close semantics.

## Relationship to `stealth-search`

`@adhd/stealth-search` exposes this through the `search` verb's `fingerprint` input: an anonymous JSON-API fetch (`directFetchSearch`) and the PDF direct fallback run through an impersonating transport, and a Chromium-family profile also aligns the page's User-Agent and client hints before navigating. Omitting `fingerprint` keeps the previous behaviour (Node's native TLS and Chrome's own identity).
