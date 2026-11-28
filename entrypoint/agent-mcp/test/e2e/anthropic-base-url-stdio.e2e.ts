/**
 * guards: agent-mcp's documented ADHD_AGENT_ANTHROPIC_BASE_URL path hands the Anthropic SDK a base URL that makes the model request land on /v1/v1/messages (or anywhere but /v1/messages) when driven over real MCP stdio
 * tier: P
 * cites: backlog 32d5fc6f AC1, AC2 (red run in teeth), AC3 (the fixture); AC4 only in part (the feed URL env var takes effect once typed price-feed config, backlog 17eee8c6, is in the build); regression of 760ca534 (fixed in d6c5caea)
 * gap: This cannot be observed at tier S because only the spawned built server resolves ADHD_AGENT_ANTHROPIC_BASE_URL through the environment cascade and getProviderConfig, builds the real Anthropic SDK client from it and sends the request over a socket; the unit spec stops at the resolved string and never sees the path the SDK appends.
 * tags: regression:32d5fc6f, regression:760ca534
 * teeth: with the d6c5caea hunk of src/config.ts reverse-applied (getProviderConfig back to normalizeBaseUrl for anthropic), rebuilt, `npx nx run agent-mcp:e2e -- anthropic-base-url-stdio` exits 1 with `AssertionError: expected [ '/v1/v1/messages' ] to deeply equal [ '/v1/messages' ]`; restored, it exits 0.
 *
 * anthropic-base-url-stdio.e2e.ts - 32d5fc6f. The documented env var, over real MCP stdio.
 *
 * The existing stdio and provider-selection e2e route the model with the SDK's OWN `ANTHROPIC_BASE_URL`, which
 * the SDK reads itself and which therefore bypasses `getProviderConfig`'s base-URL normalisation: the code that
 * double-prefixed `/v1` (760ca534). This suite sets ONLY `ADHD_AGENT_ANTHROPIC_BASE_URL` (the variable agent-mcp
 * documents) and leaves `ANTHROPIC_BASE_URL` out of the child's environment.
 *
 * Flow, every step a real MCP call to the BUILT entry (`dist/src/index.js`) over stdio, in an isolated cwd with a
 * fake HOME and its own database:
 *   agent_create (anthropic provider, model from the bundled price seed) -> agent (opens a session) ->
 *   task (background: true, returns task_id at once) -> result (wait_ms: the server holds the call open until
 *   the task is terminal, so the wait is the server's own event, never a sleep here).
 * The model is the shared loopback fixture (helpers/loopback-anthropic.ts). Assertions:
 *   - the reply text the loopback scripted comes back through `result`;
 *   - the loopback saw exactly one model request and its path was exactly `/v1/messages`;
 *   - the request body names the seed model id and carries the scripted conversation (prompt), proving the
 *     request reached the fake through the env var and not through some default.
 *
 * Network: nothing leaves the machine. The price feed URL is pointed at the fixture
 * (`ADHD_AGENT_PRICING_FEED_URL`, the typed config of backlog 17eee8c6) so the 5 s start-up pull, when that
 * config is present in the build, targets the fake. The run finishes well inside that delay and the child is
 * closed in `afterAll`.
 *
 * Not env-gated (ADR-0009 e2e lane). Fails loudly if the built entry is missing; it never skips.
 */
import type { ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { SEED_MODEL_ID, startLoopbackAnthropic, type LoopbackAnthropic } from '../helpers/loopback-anthropic.js';
import { removeScratch } from '../helpers/remove-scratch.js';

const __dirname = fileURLToPath(new URL('.', import.meta.url));
const PACKAGE_ROOT = path.resolve(__dirname, '..', '..');
const DIST_ENTRY = path.join(PACKAGE_ROOT, 'dist', 'src', 'index.js');
const REPO_ROOT = path.resolve(PACKAGE_ROOT, '..', '..');
const TMP_ROOT = path.join(REPO_ROOT, 'tmp', 'agent-mcp', 'anthropic-base-url-stdio');

const REPLY_TEXT = 'env-path-reply-32d5fc6f';
const PROMPT_TEXT = 'say the env path reply';

let tmpDir: string;
let loopback: LoopbackAnthropic;
let client: Client;
/** Resolves when the spawned agent-mcp has exited, so teardown waits on the event instead of racing its last writes. */
let childExited: Promise<void> | undefined;
let childEnv: Record<string, string>;

/** Child env: ambient `ADHD_AGENT_*` and `ANTHROPIC_*` stripped, then only what this suite means to set. */
function buildChildEnv(fakeHome: string, dbPath: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (key.startsWith('ADHD_AGENT_') || key.startsWith('ANTHROPIC_')) continue;
    if (value !== undefined) env[key] = value;
  }
  env['HOME'] = fakeHome;
  env['ADHD_AGENT_DATABASE_PATH'] = dbPath;
  env['ADHD_AGENT_TRANSPORT'] = 'stdio';
  env['ADHD_AGENT_SSE_ENABLED'] = 'false';
  // The documented variable, an ORIGIN with no /v1. ANTHROPIC_BASE_URL is deliberately absent.
  env['ADHD_AGENT_ANTHROPIC_BASE_URL'] = loopback.origin;
  env['ADHD_AGENT_ANTHROPIC_SECRET'] = 'sk-ant-api-base-url-e2e'; // pragma: allowlist secret - synthetic loopback value
  env['ADHD_AGENT_PRICING_FEED_URL'] = loopback.priceFeedUrl;
  return env;
}

function textOf(result: Awaited<ReturnType<Client['callTool']>>): string {
  return (result.content as Array<{ type: string; text?: string }>)?.[0]?.text ?? '';
}

function parseText<T>(result: Awaited<ReturnType<Client['callTool']>>): T {
  expect(result.isError, textOf(result)).not.toBe(true);
  return JSON.parse(textOf(result)) as T;
}

describe('32d5fc6f ADHD_AGENT_ANTHROPIC_BASE_URL over real MCP stdio against the built agent-mcp', () => {
  beforeAll(async () => {
    expect(
      fs.existsSync(DIST_ENTRY),
      `expected built entry at ${DIST_ENTRY}; run "npx nx build agent-mcp" first`,
    ).toBe(true);

    loopback = await startLoopbackAnthropic({ replies: [REPLY_TEXT] });

    fs.mkdirSync(TMP_ROOT, { recursive: true });
    tmpDir = fs.mkdtempSync(path.join(TMP_ROOT, 'run-'));
    const fakeHome = path.join(tmpDir, 'home');
    fs.mkdirSync(fakeHome, { recursive: true });
    childEnv = buildChildEnv(fakeHome, path.join(tmpDir, 'agents.db'));

    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [DIST_ENTRY],
      env: childEnv,
      // Hermetic cwd: no `.env` at any level of the hierarchy (ADR-0008 line 32).
      cwd: tmpDir,
    });
    client = new Client({ name: 'anthropic-base-url-e2e', version: '1.0.0' }, { capabilities: {} });
    await client.connect(transport);
    // The SDK keeps the ChildProcess private; read it once, with a guard, to wait on its `close` event at teardown.
    const child = (transport as unknown as { _process?: ChildProcess })._process;
    if (typeof child?.once !== 'function') throw new Error('anthropic-base-url-stdio: cannot reach the spawned child process');
    childExited = new Promise<void>((resolve) => {
      if (child.exitCode !== null || child.signalCode !== null) resolve();
      else child.once('close', () => resolve());
    });
  }, 60_000);

  afterAll(async () => {
    try {
      await client?.close();
    } catch (err) {
      console.error('anthropic-base-url-stdio: client close failed (the child may already have exited)', err);
    }
    await childExited;
    try {
      await loopback?.close();
    } catch (err) {
      console.error('anthropic-base-url-stdio: loopback close failed', err);
    }
    if (tmpDir) removeScratch(tmpDir, TMP_ROOT);
  });

  it('32d5fc6f AC1: the child is configured through ADHD_AGENT_ANTHROPIC_BASE_URL only, never the SDK ANTHROPIC_BASE_URL', () => {
    expect(childEnv['ANTHROPIC_BASE_URL']).toBeUndefined();
    expect(childEnv['ADHD_AGENT_ANTHROPIC_BASE_URL']).toBe(loopback.origin);
    expect(new URL(loopback.origin).pathname).toBe('/');
  });

  it('32d5fc6f AC1: agent_create, task (background), result returns the loopback reply and the model saw exactly the path /v1/messages', async () => {
    parseText(
      await client.callTool({
        name: 'agent_create',
        arguments: {
          name: 'base-url-e2e-agent',
          provider: { type: 'anthropic', model: SEED_MODEL_ID, env: { secret: 'ADHD_AGENT_ANTHROPIC_SECRET' } },
          systemPrompt: 'You are a test agent.',
          mcpServers: {},
          permissions: {},
          nativeTooling: { fs: false, shell: false, dispatch: false },
        },
      }),
    );
    const { session_id } = parseText<{ session_id: string }>(
      await client.callTool({ name: 'agent', arguments: { name: 'base-url-e2e-agent' } }),
    );

    const fired = parseText<{ task_id: string; status: string }>(
      await client.callTool({
        name: 'task',
        arguments: { session_id, prompt: PROMPT_TEXT, background: true },
      }),
    );
    expect(fired.task_id).toBeTruthy();

    // The server holds `result` open until the task is terminal (wait_ms is a server-side bound, not a sleep).
    const done = parseText<{ status: string; result?: string }>(
      await client.callTool({ name: 'result', arguments: { task_id: fired.task_id, wait_ms: 30_000 } }),
    );
    expect(done.status).toBe('completed');
    expect(done.result).toBe(REPLY_TEXT);

    // The model request reached the loopback, and only through its documented path.
    expect(loopback.messageRequests().map((r) => r.path)).toEqual(['/v1/messages']);
    expect(loopback.paths().filter((p) => p !== '/api/v1/models')).toEqual(['/v1/messages']);
    const body = loopback.messageRequests()[0]!.body as { model?: string; messages?: unknown };
    expect(body.model).toBe(SEED_MODEL_ID);
    expect(JSON.stringify(body.messages)).toContain(PROMPT_TEXT);
  }, 60_000);
});
