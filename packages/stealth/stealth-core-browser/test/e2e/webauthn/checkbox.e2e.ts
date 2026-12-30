/**
 * guards: the checkbox is read from its markup instead of its live state, a checked box is toggled off, or the box is
 *   ticked only after the button was pressed
 * tier: A (real headless Chrome on its own port and a temporary profile; loopback fixture page; no virtual key is used)
 * cites: backlog a44cc739
 * teeth: red: npx vitest run -c vitest.e2e.config.ts test/e2e/webauthn -> the checked-by-script case fails when the state is
 *   read from the `checked` attribute
 */
import { execSync, spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CdpSession } from '../../../src/lib/cdp/session.js';
import {
  createPageTarget,
  getChromeInfo,
} from '../../../src/lib/cdp/targets.js';
import { runCeremony } from '../../../src/lib/webauthn/ceremony.js';

const chromePath = (): string =>
  process.env['CHROME_PATH'] ??
  (process.platform === 'darwin'
    ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
    : execSync('which google-chrome || which chromium', {
        encoding: 'utf8',
      }).trim());

const LABEL =
  'Do not challenge publish operations from IP address 127.0.0.1 for the next 5 minutes';

/** The button writes what the box held at the moment it was pressed into the title. */
const page = (box: string, script = ''): string =>
  `<!doctype html><title>waiting</title><main>${box}
  <button id="go" onclick="document.title='pressed:'+(document.getElementById('optin')?.checked ?? 'none')">Use security key</button>
  </main><script>${script}</script>`;

const PAGES: Record<string, string> = {
  '/unchecked': page(
    `<input type="checkbox" id="optin"><label for="optin">${LABEL}</label>`,
  ),
  '/checked-by-script': page(
    `<input type="checkbox" id="optin"><label for="optin">${LABEL}</label>`,
    'document.getElementById("optin").checked = true',
  ),
  '/hidden-input': page(
    `<input type="checkbox" id="optin" style="display:none"><label for="optin">${LABEL}</label>`,
  ),
  '/wrapped': page(
    `<label><input type="checkbox" id="optin"> ${LABEL}</label>`,
  ),
  '/absent': page(''),
};

let server: Server;
let origin: string;
let chrome: ChildProcess;
let profile: string;
let cdpHost: string;

beforeAll(async () => {
  server = createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end(PAGES[req.url ?? ''] ?? '');
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  profile = mkdtempSync(join(tmpdir(), 'checkbox-chrome-'));
  chrome = spawn(
    chromePath(),
    [
      '--headless=new',
      '--remote-debugging-port=0',
      `--user-data-dir=${profile}`,
      '--no-first-run',
      '--no-default-browser-check',
      ...(process.platform === 'linux' ? ['--no-sandbox'] : []),
      'about:blank',
    ],
    { stdio: 'ignore' },
  );
  const portFile = join(profile, 'DevToolsActivePort');
  const deadline = Date.now() + 20_000;
  while (
    !existsSync(portFile) ||
    !readFileSync(portFile, 'utf8').includes('\n')
  ) {
    if (Date.now() > deadline) throw new Error('Chrome did not start');
    await new Promise((r) => setTimeout(r, 100));
  }
  cdpHost = `127.0.0.1:${readFileSync(portFile, 'utf8').split('\n')[0]}`;
  await getChromeInfo(cdpHost);
}, 30_000);

afterAll(async () => {
  const gone = new Promise((r) => chrome.once('exit', r));
  chrome.kill();
  await gone;
  server.close();
  rmSync(profile, { recursive: true, force: true, maxRetries: 5 });
});

async function approve(
  path: string,
  options: { check?: string; checkLabel?: string },
) {
  const { pageWsUrl } = await createPageTarget(cdpHost, { foreground: true });
  const session = new CdpSession();
  await session.connect(pageWsUrl, 10_000);
  try {
    const result = await runCeremony(session, {
      url: `${origin}${path}`,
      store: { list: () => [], upsert: async () => ({ added: 0, updated: 0 }) },
      timeoutMs: 2000,
      mode: 'answer',
      click: '#go',
      ...options,
    });
    return { checkbox: result.checkbox, title: result.page?.title };
  } finally {
    session.close();
  }
}

describe('a checkbox ticked before the click, in real Chrome', () => {
  it('ticks an unchecked box before the button is pressed', async () => {
    expect(await approve('/unchecked', { check: '#optin' })).toEqual({
      checkbox: 'checked',
      title: 'pressed:true',
    });
  });

  it('leaves a box that only the live state shows as checked', async () => {
    expect(await approve('/checked-by-script', { check: '#optin' })).toEqual({
      checkbox: 'already_checked',
      title: 'pressed:true',
    });
  });

  it('ticks a hidden input through its label', async () => {
    expect(await approve('/hidden-input', { check: '#optin' })).toEqual({
      checkbox: 'checked',
      title: 'pressed:true',
    });
  });

  it('finds a box wrapped in its label by the label text', async () => {
    expect(
      await approve('/wrapped', {
        check: '#renamed',
        checkLabel: 'do not challenge',
      }),
    ).toEqual({ checkbox: 'checked', title: 'pressed:true' });
  });

  it('presses the button when the page has no checkbox', async () => {
    expect(
      await approve('/absent', {
        check: '#optin',
        checkLabel: 'do not challenge',
      }),
    ).toEqual({ checkbox: 'not_found', title: 'pressed:none' });
  });
});
