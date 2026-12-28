import pino from 'pino';
import pretty from 'pino-pretty';
import type { Logger, LoggerOptions } from 'pino';

export type { Logger };

/** Log output format. `pretty` is colorized human-readable; `json` is raw jsonl. */
export type LogFormat = 'json' | 'pretty';

export interface CreateLoggerOptions {
  /** pino log level. Default: `info`. */
  level?: string;
  /**
   * Output format. Default: `pretty` when the destination is a TTY, else `json`.
   * `pretty` routes through pino-pretty (colorized, timestamped); `json` emits jsonl.
   */
  format?: LogFormat;
  /**
   * Where logs are written. Default: stderr (fd 2) — NEVER stdout, which is the
   * MCP stdio JSON-RPC channel. Pass a filesystem path to write logs to a file.
   */
  destination?: string;
}

/** Longest wait for a stderr reader that is taking nothing: 10 x 100 ms. */
const STDERR_STALL_RETRIES = 10;
/** Cap on lines held while stderr cannot be written; later lines are dropped. */
const STDERR_MAX_BUFFER = 16 * 1024 * 1024;

/**
 * A stderr destination that can never keep the process alive.
 *
 * `sync: true` means pino registers no flush-on-exit hook. That hook calls
 * sonic-boom's `flushSync`, which loops forever on EPIPE (and any other error
 * that is not EAGAIN/EBUSY). A synchronous write to a full pipe would instead
 * block on a reader that has stopped, so the EAGAIN retry is bounded.
 */
function stderrDestination() {
  let pending = -1;
  let attempts = 0;
  const dest = pino.destination({
    dest: 2,
    sync: true,
    maxLength: STDERR_MAX_BUFFER,
    retryEAGAIN: (_err: Error, chunkLength: number) => {
      attempts = chunkLength === pending ? attempts + 1 : 0;
      pending = chunkLength;
      return attempts < STDERR_STALL_RETRIES;
    },
  });
  dest.on('write', (written: number) => {
    if (written > 0) attempts = 0;
  });
  // A failed write to the log channel has nowhere to be reported; without a
  // listener it is thrown out of the caller's logger.info().
  dest.on('error', () => undefined);
  return dest;
}

/**
 * Build the shared apigen pino logger.
 *
 * Logging always targets stderr or a file — never stdout — so the MCP stdio
 * transport's JSON-RPC channel on stdout stays free of log noise.
 *
 * @param opts - level, format (`json` | `pretty`), and destination (stderr or a file path).
 * @returns a configured pino {@link Logger}.
 */
export function createLogger(opts: CreateLoggerOptions = {}): Logger {
  const level = opts.level ?? 'info';
  const toFile =
    typeof opts.destination === 'string' && opts.destination.length > 0;

  // Default format: pretty on an interactive stderr TTY, json otherwise.
  const isTty = !toFile && Boolean(process.stderr.isTTY);
  const format: LogFormat = opts.format ?? (isTty ? 'pretty' : 'json');

  const options: LoggerOptions = { level };

  if (format === 'pretty') {
    const prettyOptions = {
      colorize: !toFile,
      translateTime: 'SYS:HH:MM:ss.l',
      ignore: 'pid,hostname',
    };
    if (!toFile) {
      // In-process, on the guarded stderr destination: a transport worker
      // writing fd 2 keeps the process alive when nobody reads stderr.
      return pino(
        options,
        pretty({
          ...prettyOptions,
          sync: true,
          destination: stderrDestination(),
        }),
      );
    }
    options.transport = {
      target: 'pino-pretty',
      options: { ...prettyOptions, destination: opts.destination, mkdir: true },
    };
    return pino(options);
  }

  // json: raw jsonl. File destination via pino.destination, else fd 2 (stderr).
  const dest = toFile
    ? pino.destination({ dest: opts.destination, mkdir: true, sync: true })
    : stderrDestination();
  return pino(options, dest);
}
