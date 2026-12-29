/**
 * loopback-anthropic.ts - the shared loopback Anthropic model for agent-mcp e2e suites (backlog 32d5fc6f AC3, AC4).
 *
 * One in-process `node:http` server on 127.0.0.1 that plays two roles, so an e2e that spawns the built
 * agent-mcp never leaves the machine and never needs a real key:
 *
 *   1. The model. `POST /v1/messages` answers with a streamed Anthropic SSE message. Replies come from a
 *      scripted queue; each turn is plain text, or a `tool_use` block (for example
 *      `builtin__request_human_input` with a chosen `prompt`), or text followed by a tool call. When the
 *      queue is empty the model answers {@link DEFAULT_REPLY_TEXT}. Usage is scripted per turn (default
 *      {@link DEFAULT_USAGE}). The response `model` field echoes {@link SEED_MODEL_ID}, a model id the
 *      bundled price seed prices, so a run is billed rather than "unpriced".
 *   2. The price feed. `GET /api/v1/models` serves the bundled OpenRouter snapshot in the live feed's
 *      `{ data: [...] }` shape (the same prices the store is seeded with, so the pull is a no-op, never an
 *      anomaly). {@link LoopbackAnthropic.priceFeedUrl} is the value to hand agent-mcp's typed price-feed
 *      URL (`ADHD_AGENT_PRICING_FEED_URL`, backlog 17eee8c6), which makes the 5 s start-up pull target this
 *      fake instead of openrouter.ai.
 *
 * It records EVERY request it receives (method, path, headers, parsed body) and exposes the counts, so a
 * test asserts what reached the wire, for example that the model saw exactly the path `/v1/messages`.
 *
 * Waiting is event-driven: {@link LoopbackAnthropic.waitForMessageRequests} resolves when the Nth model
 * request has ARRIVED, and {@link LoopbackAnthropic.hold} is a latch that keeps responses open until
 * `release()` (or until the client drops the socket, which is what a killed agent-mcp child does). No
 * helper here sleeps.
 *
 * Consumers: the anthropic-base-url stdio e2e (32d5fc6f), the dispatch-orchestrator AgentMcpRunner
 * reconnect e2e (1938474d), and the dispatch-cli session, guard and write-coordination e2e (8f683e7b,
 * 4082676f, c055be2e).
 *
 * Not a test file (no `.e2e.` in the name), so vitest does not collect it.
 */
import { createServer, type IncomingHttpHeaders, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';

import { parseBundledSnapshot } from '@adhd/agent-core-provider';

/**
 * The model id the loopback serves and agents are created with. It is taken from the bundled price seed:
 * `claude-sonnet-4-6` prices as `anthropic/claude-sonnet-4.6`, an id present in the seed
 * (asserted at fixture start, so a seed change fails loudly here instead of producing an unpriced run).
 */
export const SEED_MODEL_ID = 'claude-sonnet-4-6';
const SEED_MODEL_OPENROUTER_ID = 'anthropic/claude-sonnet-4.6';

/** Text the model answers when the scripted queue is empty. */
export const DEFAULT_REPLY_TEXT = 'pong';
/** Usage reported for a turn that does not script its own. */
export const DEFAULT_USAGE: ScriptedUsage = { input_tokens: 11, output_tokens: 7 };

export interface ScriptedUsage {
  input_tokens: number;
  output_tokens: number;
}

export interface ScriptedToolUse {
  /** Tool name exactly as the model would emit it, for example `builtin__request_human_input`. */
  name: string;
  /** The tool arguments, for example `{ prompt: 'which branch?' }`. */
  input: Record<string, unknown>;
  /** Defaults to a unique `toolu_loopback_<n>` id. */
  id?: string;
}

/** One scripted model turn: a plain string is a text reply. */
export type ScriptedTurn =
  | string
  | {
      text?: string;
      toolUse?: ScriptedToolUse;
      usage?: ScriptedUsage;
    };

export interface RecordedRequest {
  method: string;
  /** URL path without the query string, for example `/v1/messages`. */
  path: string;
  headers: IncomingHttpHeaders;
  /** Parsed JSON when the body is JSON, the raw text otherwise, `undefined` when empty. */
  body: unknown;
}

export interface LoopbackLatch {
  /** Resolves the held responses. Idempotent. */
  release(): void;
}

export interface LoopbackAnthropic {
  /** `http://127.0.0.1:<port>`: the value for `ADHD_AGENT_ANTHROPIC_BASE_URL` (an origin, no `/v1`). */
  readonly origin: string;
  /** `<origin>/api/v1/models`: the value for agent-mcp's typed price-feed URL. */
  readonly priceFeedUrl: string;
  /** Every request received, in arrival order (model and price feed). */
  readonly requests: readonly RecordedRequest[];
  /** Total requests received, of any path. */
  requestCount(): number;
  /** Model requests only (`POST /v1/messages`, whatever the prefix). */
  messageRequests(): RecordedRequest[];
  messageRequestCount(): number;
  /** Price-feed requests received. */
  priceFeedRequestCount(): number;
  /** The path of every request received, in arrival order. */
  paths(): string[];
  /** Appends turns to the scripted reply queue. */
  script(...turns: ScriptedTurn[]): void;
  /** Resolves once at least `n` model requests have arrived (immediately if they already have). */
  waitForMessageRequests(n: number): Promise<void>;
  /**
   * Latch: from now until `release()`, model responses are held open after the request arrives. A held
   * response is dropped when the client closes its socket.
   */
  hold(): LoopbackLatch;
  close(): Promise<void>;
}

export interface StartLoopbackOptions {
  /** Initial scripted queue. */
  replies?: ScriptedTurn[];
}

interface Waiter {
  n: number;
  resolve: () => void;
}

let toolIdCounter = 0;

function sse(res: ServerResponse, event: string, data: unknown): void {
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

function writeTurn(res: ServerResponse, turn: ScriptedTurn): void {
  const spec = typeof turn === 'string' ? { text: turn } : turn;
  const usage = spec.usage ?? DEFAULT_USAGE;
  const hasTool = spec.toolUse !== undefined;
  const text = spec.text ?? (hasTool ? undefined : DEFAULT_REPLY_TEXT);

  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
  sse(res, 'message_start', {
    type: 'message_start',
    message: {
      id: `msg_loopback_${++toolIdCounter}`,
      type: 'message',
      role: 'assistant',
      model: SEED_MODEL_ID,
      content: [],
      stop_reason: null,
      stop_sequence: null,
      usage: { input_tokens: usage.input_tokens, output_tokens: 1 },
    },
  });
  let index = 0;
  if (text !== undefined) {
    sse(res, 'content_block_start', { type: 'content_block_start', index, content_block: { type: 'text', text: '' } });
    sse(res, 'content_block_delta', { type: 'content_block_delta', index, delta: { type: 'text_delta', text } });
    sse(res, 'content_block_stop', { type: 'content_block_stop', index });
    index++;
  }
  if (spec.toolUse) {
    const id = spec.toolUse.id ?? `toolu_loopback_${++toolIdCounter}`;
    sse(res, 'content_block_start', {
      type: 'content_block_start',
      index,
      content_block: { type: 'tool_use', id, name: spec.toolUse.name, input: {} },
    });
    sse(res, 'content_block_delta', {
      type: 'content_block_delta',
      index,
      delta: { type: 'input_json_delta', partial_json: JSON.stringify(spec.toolUse.input) },
    });
    sse(res, 'content_block_stop', { type: 'content_block_stop', index });
  }
  sse(res, 'message_delta', {
    type: 'message_delta',
    delta: { stop_reason: hasTool ? 'tool_use' : 'end_turn', stop_sequence: null },
    usage: { output_tokens: usage.output_tokens },
  });
  sse(res, 'message_stop', { type: 'message_stop' });
  res.end();
}

/**
 * The bundled price seed (`parseBundledSnapshot`, the same data agent-mcp seeds its store from) re-served in
 * the live feed's `{ data: [...] }` wire shape, so a pull of it changes no price.
 */
function loadFeedBody(): string {
  const seed = parseBundledSnapshot();
  if (!seed.models.some((m) => m.modelId === SEED_MODEL_OPENROUTER_ID)) {
    throw new Error(
      `loopback-anthropic: ${SEED_MODEL_OPENROUTER_ID} is not in the bundled price seed; ` +
        `SEED_MODEL_ID must be a model the seed prices`,
    );
  }
  return JSON.stringify({
    data: seed.models.map((m) => ({
      id: m.modelId,
      name: m.modelId,
      pricing: {
        ...(JSON.parse(m.rawJson) as Record<string, unknown>),
        ...(m.overridesJson === null ? {} : { overrides: JSON.parse(m.overridesJson) as unknown }),
      },
    })),
  });
}

/** Starts the loopback model and price feed on an ephemeral 127.0.0.1 port. */
export async function startLoopbackAnthropic(options: StartLoopbackOptions = {}): Promise<LoopbackAnthropic> {
  const feedBody = loadFeedBody();
  const requests: RecordedRequest[] = [];
  const queue: ScriptedTurn[] = [...(options.replies ?? [])];
  const waiters: Waiter[] = [];
  const sockets = new Set<Socket>();
  let latch: { released: Promise<void>; release: () => void } | undefined;

  const messageRequests = (): RecordedRequest[] =>
    requests.filter((r) => r.method === 'POST' && r.path.endsWith('/messages'));

  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const urlPath = (req.url ?? '').split('?')[0] ?? '';
      const raw = Buffer.concat(chunks).toString('utf8');
      let body: unknown;
      if (raw.length > 0) {
        try {
          body = JSON.parse(raw);
        } catch {
          body = raw;
        }
      }
      requests.push({ method: req.method ?? '', path: urlPath, headers: req.headers, body });

      if (req.method === 'GET' && urlPath === '/api/v1/models') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(feedBody);
        return;
      }

      if (req.method === 'POST' && urlPath.endsWith('/messages')) {
        const arrived = messageRequests().length;
        for (const w of [...waiters]) {
          if (arrived >= w.n) {
            waiters.splice(waiters.indexOf(w), 1);
            w.resolve();
          }
        }
        const turn = queue.shift() ?? DEFAULT_REPLY_TEXT;
        const held = latch;
        if (held) {
          let closed = false;
          res.on('close', () => {
            closed = true;
          });
          void held.released.then(() => {
            if (!closed && !res.writableEnded) writeTurn(res, turn);
          });
          return;
        }
        writeTurn(res, turn);
        return;
      }

      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: `loopback-anthropic: no route for ${req.method} ${urlPath}` }));
    });
  });
  server.on('connection', (s) => {
    sockets.add(s);
    s.on('close', () => sockets.delete(s));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  return {
    origin,
    priceFeedUrl: `${origin}/api/v1/models`,
    requests,
    requestCount: () => requests.length,
    messageRequests,
    messageRequestCount: () => messageRequests().length,
    priceFeedRequestCount: () => requests.filter((r) => r.path === '/api/v1/models').length,
    paths: () => requests.map((r) => r.path),
    script(...turns) {
      queue.push(...turns);
    },
    waitForMessageRequests(n) {
      if (messageRequests().length >= n) return Promise.resolve();
      return new Promise<void>((resolve) => waiters.push({ n, resolve }));
    },
    hold() {
      let release!: () => void;
      const released = new Promise<void>((resolve) => {
        release = resolve;
      });
      latch = { released, release };
      return {
        release: () => {
          release();
          if (latch?.released === released) latch = undefined;
        },
      };
    },
    async close() {
      latch?.release();
      for (const s of sockets) s.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
