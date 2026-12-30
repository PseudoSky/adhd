## 0.1.3 (2026-12-30)

### 🚀 Features

- **publish:** time the approval and the registry verify in publish metrics ([f2be4ac71](https://github.com/PseudoSky/adhd/commit/f2be4ac71))
- **stealth:** tick a checkbox before the auth click; tick npm's approval cooldown box ([b8abdf49a](https://github.com/PseudoSky/adhd/commit/b8abdf49a))
- **stealth:** answer passkey requests with 'auth'; approve local publishes with it ([4aa915a0a](https://github.com/PseudoSky/adhd/commit/4aa915a0a))

### 🩹 Fixes

- **stealth:** the reaper keeps a run's history setting after it exits ([8fd6d82cd](https://github.com/PseudoSky/adhd/commit/8fd6d82cd))
- **publish:** record the approval as phases, not as a second subprocess ([275c99ec9](https://github.com/PseudoSky/adhd/commit/275c99ec9))
- **stealth:** honour the idle timeout after a run exits; auth leaves closing to the debounce ([1c295707b](https://github.com/PseudoSky/adhd/commit/1c295707b))
- **stealth:** MCP host honours --cdp-port; one auth ceremony at a time on the shared Chrome ([01b05a47e](https://github.com/PseudoSky/adhd/commit/01b05a47e))
- **stealth:** one shared entry point for the managed Chrome; configured profile applies to every operation ([a72101535](https://github.com/PseudoSky/adhd/commit/a72101535))
- **stealth:** one Chrome for every run: search follows the profile's port, idle close is opt-in, docs ([0fda40114](https://github.com/PseudoSky/adhd/commit/0fda40114))
- **stealth:** keep one Chrome running across auth calls and keep-alive runs; close on request from any process ([7466f3b1b](https://github.com/PseudoSky/adhd/commit/7466f3b1b))
- **stealth:** attach to the profile's running Chrome instead of starting another ([ccafe16f6](https://github.com/PseudoSky/adhd/commit/ccafe16f6))
- **ci:** make four suites independent of the developer's machine (no capability change) ([2003af070](https://github.com/PseudoSky/adhd/commit/2003af070))

### ❤️ Thank You

- pseudosky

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
