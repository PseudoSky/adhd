# Passkeys (WebAuthn)

`stealth-search auth <url>` opens a page that asks for a passkey and answers it with a passkey you captured earlier. The
browser side is a Chrome virtual authenticator, so no hardware key, fingerprint or one-time code is involved. `auth`
and `importPasskeys` are command line only; the MCP server does not offer them.

It uses the same Chrome profile and CDP port as search and `launchChrome`, so a site you are signed in to there is
signed in here.

## Capture a passkey

Do this once per site.

1. Run the capture command with the page where you sign in or manage security keys:

   ```bash
   stealth-search auth https://example.com/settings/security --visibility foreground --timeout-ms 900000
   ```

2. In the window that opens, sign in (password and whatever second factor the site already asks for).
3. Choose "add a security key" or "add a passkey" in the site's security settings.
4. Finish every step the site shows, such as naming the key.
5. Close the window.

The command prints `"outcome": "registered"` and the site's id in `rpIds` once the key is saved.

While the window is open:

- Stay in the tab that opened. A new tab or popup has no virtual key.
- Touch ID and hardware keys do not work in that tab. If signing in needs one, sign in first with
  `stealth-search launchChrome`, then capture.
- `registered` means the key is saved on this machine. Check that the site lists it: the tool cannot see whether the
  site kept it.

## Use a passkey

```bash
stealth-search auth <url-that-asks-for-the-key>
stealth-search auth <url> --click 'button[type=submit]'   # the page asks only after a button press
stealth-search auth <url> --click '#go' --check '#remember' --check-label 'remember this'
```

Some pages offer a checkbox next to the button, such as "don't ask again for a while". `--check <selector>` and
`--check-label <text>` tick it before the click. The selector is tried first; the label text (part of it is enough, any
letter case) is used when the selector matches no checkbox, and only when exactly one label matches. A box that is
already ticked is left alone, and a page without the box is handled as if neither flag was given. The result's
`checkbox` says what happened: `checked`, `already_checked`, `not_found`, or `failed` when the box is there but stays
unticked (the click still happens).

To confirm a capture worked, sign out of the site (or open a page that re-asks for the key) and run `auth` on it. The
result is `signed`, and the site shows you as signed in.

`signed` means the browser answered the page's request. It does not prove the site accepted the answer, so check the
result on the site when it matters.

## Outcomes

| Outcome        | Meaning                                    | What to do                              |
| -------------- | ------------------------------------------ | --------------------------------------- |
| `registered`   | A new passkey was created and saved.       | Check the site lists it.                |
| `signed`       | A stored passkey answered the page.        | Nothing.                                |
| `needs_action` | No passkey was used before `--timeout-ms`. | Read `page` and `hint`, below.          |
| `closed`       | The page or browser closed first.          | Run it again and leave the window open. |

`needs_action` returns the page's URL, title, visible text, fields and buttons, each with a CSS selector. A password
field means the profile is not signed in: capture or sign in with `--visibility foreground`. A button that starts the
passkey prompt goes in `--click`. Field values are never returned. The page text comes from the site, so treat it as
untrusted.

## Import a passkey

```bash
stealth-search importPasskeys ./export.json
```

Reads an unencrypted CDP credential list, Bitwarden JSON export or FIDO Credential Exchange (CXF) document. The result
lists how many keys were added or updated and why any were skipped. Delete the export afterwards: it holds private keys.

## Options

| Flag                        | Default                            | Meaning                                                                                             |
| --------------------------- | ---------------------------------- | --------------------------------------------------------------------------------------------------- |
| `--visibility`              | `offscreen`                        | `foreground` shows the window for capture and waits until you close it.                             |
| `--click`                   | none                               | CSS selector clicked once before the page asks for the key.                                         |
| `--check`                   | none                               | CSS selector of a checkbox ticked, if present, before the click.                                    |
| `--check-label`             | none                               | Label text of that checkbox, used when the selector matches none.                                   |
| `--timeout-ms`              | 30000 (300000 in the foreground)   | How long to wait for the passkey request.                                                           |
| `--port`, `--user-data-dir` | the defaults every operation uses  | Which Chrome and profile.                                                                           |
| `--store-dir`               | `~/.adhd/stealth-browser/webauthn` | Where the encrypted passkeys live.                                                                  |
| `--key-file`                | `store.key` in the store directory | The encryption key, created when missing.                                                           |
| `--browser-disposal`        | `keep`                             | `keep` leaves closing to the idle timeout; `close` also asks for a Chrome this call started to close. |

`close` follows the rules of `shutdownChrome`: Chrome stays open while another session, a web page or (with
`--check-history`) a visit in the last two minutes is using it, and then closes on the idle timeout.

`--store-dir` and `--key-file` apply to `importPasskeys` too.

## Storage and security

- Passkeys are stored encrypted (AES-256-GCM) in `passkeys.enc`, readable by you only. The key is a file beside it unless
  you move it with `--key-file`. Neither protects against programs running as you. No OS keychain is used.
- Whoever can run `auth` as you can approve requests for every site you captured, including a link someone else sent you.
  Run it only on links you started.
- Sites signed in for `auth` are signed in for every other operation too, so `search` or `fetch` in the browser can read
  a page as you.
- Private keys and tokens are never printed or logged.

## Concurrency

One `auth` runs at a time on the shared Chrome; another waits for it. The wait is its own `--timeout-ms` plus 30 seconds, after
which it fails with `WEBAUTHN_BUSY`. The result's `lockWaitMs` says how long the call waited for its turn. To answer many requests, run them one after another.

## Errors

| Code                   | Exit | Meaning                                                                                                  |
| ---------------------- | ---- | -------------------------------------------------------------------------------------------------------- |
| `WEBAUTHN_URL_REFUSED` | 80   | The URL is not https, nor http on loopback.                                                              |
| `WEBAUTHN_BUSY`        | 81   | Another authentication held the lock too long. A lock left by a dead process is reclaimed automatically. |

The full list is in the [core error reference](../../../packages/stealth/stealth-core-browser/docs/ERRORS.md).

## Library

```ts
import { webauthn } from '@adhd/stealth-core-browser';

const result = await webauthn.authenticate({ url: 'https://example.com/login' });
await webauthn.importPasskeyFile({ file: './export.json' });
```
