## 0.1.2 (2026-12-28)

### 🩹 Fixes

- the exit hooks handle SIGHUP (exit 129)

### ❤️ Thank You

- pseudosky

## 0.1.1 (2026-12-11)

### 🩹 Fixes

- ⚠️ **stealth-core-browser:** stop only what this process launched; refuse held ports without lsof ([0a2003b14](https://github.com/PseudoSky/adhd/commit/0a2003b14))

### ⚠️ Breaking Changes

- **stealth-core-browser:** stop only what this process launched; refuse held ports without lsof ([0a2003b14](https://github.com/PseudoSky/adhd/commit/0a2003b14))
  ChromeManager.shutdown() no longer stops a Chrome this process
  did not launch. The reaper default scope is launched-only, so a reaper no
  longer closes an attached Chrome unless reaperScope is set to port-occupant.
  Backlog cd56e9cd, 852812bf, dd6eaaf1, 4a95566f.

### ❤️ Thank You

- pseudosky

# Changelog

All notable changes to `@adhd/stealth-core-browser` are documented here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [Unreleased]

### Added

- `fingerprint` namespace: impersonates a browser's TLS ClientHello (JA3/JA4), HTTP/2 SETTINGS/pseudo-header order and default headers on non-browser HTTP requests through the lazily loaded `wreq-js` engine, with profiles/aliases, custom TLS/HTTP2 overrides, per-request `resolve` IP pinning, manual redirects and a `bytes(maxBytes)` body cap. `applyFingerprintToChrome` aligns Chrome's User-Agent and client hints for Chromium-family profiles; non-Chromium profiles report `chrome-native` (Chrome's TLS stays native).
- Fingerprint error codes `FINGERPRINT_UNAVAILABLE` (50), `FINGERPRINT_PROFILE_UNKNOWN` (51) and `FINGERPRINT_FAILED` (52); new `e2e` lane and `docs/FINGERPRINT.md`.
- Dependency: `wreq-js` (MIT).

### Removed

- The unimplemented `ProfileClient.getOpenTabs()` stub (it only warned and returned `[]`). Use `listPageTargets()` for the open tabs of a running Chrome.

## [0.1.0] - 2026-10-27

Migration release: the Chrome runner library moves out of the `agent-browser` project into this package, with `@adhd/stealth-search` as its consumer.

### Added

- Six flat verbs: `chromeStatus`, `launchChrome`, `shutdownChrome`, `listPageTargets`, `checkChromeActivity`, `getPageContext`. Each takes one plain object and returns plain JSON.
- Namespaces on the one package root (no subpath exports): `cdp`, `storage`, `capture`, `parsers`, `chromeManager`, `lifecycle`, `recording`, `endpoint`.
- `StealthCoreBrowserError` with a stable `code` registry (`ERROR_CODES`, `exitCodeFor`); see `docs/ERRORS.md`.
- Endpoint policy: loopback hosts only unless the hosting process calls `endpoint.configureEndpointPolicy`.
- Chrome lifecycle: race-free auto-start, idle timer, a reaper that defers to other sessions and open pages, a launch circuit breaker and a per-port state directory.
- Documentation: `docs/CONFIGURATION.md`, `docs/RESPONSIBLE-USE.md`, `docs/EXAMPLES.md` and runnable `examples/`.

### Changed

- Chrome is launched without `--enable-automation` and pages are read without `Runtime.evaluate`; this is the whole meaning of "stealth" in this package.
- The package is library-only. The CLI and the MCP server are hosted by `@adhd/stealth-search`.

### Notes

- The Google result-page parsers are provisional: they are verified against synthetic fixtures only.
- macOS is the verified platform; Linux and Windows code paths are untested. See `docs/CONFIGURATION.md`.
