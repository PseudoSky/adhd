# TLS and HTTP fingerprint impersonation

The `fingerprint` input of `search` selects a browser TLS/HTTP2 fingerprint profile. The library that implements it is `@adhd/stealth-core-browser`'s `fingerprint` namespace; see its `docs/FINGERPRINT.md` for the engine and profile catalog.

## What it does

- **Anonymous JSON-API fetches** (the `network` strategy of providers with `directFetch`, such as `npm`, `github`, `wikipedia`, ...) and the **PDF direct fallback** of the `fetch` provider send the selected profile's TLS ClientHello (JA3/JA4), HTTP/2 SETTINGS and pseudo-header order, and default headers (User-Agent, `sec-ch-ua*`, `accept*`). The placeholder `stealth-search/0.1` / `FETCH_UA` User-Agent is replaced by the profile's User-Agent.
- **The Chrome leg**: a Chromium-family profile (`chrome`, `edge`, `opera`) sets Chrome's User-Agent, User-Agent Client Hints, Accept-Language and `navigator.platform` through CDP `Emulation.setUserAgentOverride` before navigation. Chrome's TLS handshake is native Chrome.

## What it does not do

- A **non-Chromium profile** (`firefox`, `safari`, `okhttp`) is used by the non-browser fetches, but the browser leg keeps Chrome's native identity and is reported as `chrome-native`: pairing a Firefox User-Agent with Chrome's TLS fingerprint would be a mismatch. There is no TLS-terminating egress proxy.
- It does not solve CAPTCHAs, rotate identities or make the tool invisible to a site.

## Input and result

`search` accepts `fingerprint: string` (alias or concrete profile id, for example `chrome`, `chrome_149`, `firefox_151`, `safari_18`). Omitted, the previous behaviour is unchanged: Node's native TLS and Chrome's own identity. An unknown profile is a `SEARCH_FAILED` with `detail.reason` `fingerprint-unknown` before any Chrome work or page opens; a missing engine is `SEARCH_FAILED` with `detail.reason` `fingerprint-unavailable`.

When a profile is set, every `search` result carries:

```json
{ "fingerprint": { "profile": "chrome_149", "browser": "profile-aligned" } }
```

`browser` is `profile-aligned` for a Chromium-family profile and `chrome-native` for any other.

## Verified profiles

The shared engine is verified against a loopback TLS ClientHello capture (`nx run stealth-search:e2e` drives the real search path against a local TLS server):

| Profile | JA4 |
|---|---|
| `chrome_149` | `t13d1516h2_8daaf6152771_d8a2da3f94cd` |
| `firefox_151` | `t13d1717h2_5b57614c22b0_3cbfd9057e0d` |
| `safari_18` | `t13d2014h2_a09f3c656075_14788d8d241b` |
