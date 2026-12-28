import { reportFailure } from './verbs/failure';

/** How long after shutdown queued stderr lines may take before they are dropped. */
const STDERR_GRACE_MS = 2_000;

/**
 * Keeps diagnostics from deciding how a long-lived entry ends. A closed stderr
 * would raise an unhandled EPIPE, and lines queued on a stderr nobody reads
 * would hold the process open for ever: after `signal` or the call to the
 * returned function, the process exits once the grace period passes. The timer
 * is unref'd, so it only fires when something else is still holding the loop.
 */
export function boundStderr(signal: AbortSignal): () => void {
  process.stderr.on('error', () => undefined);
  const arm = (): void =>
    void setTimeout(() => process.exit(), STDERR_GRACE_MS).unref();
  signal.addEventListener('abort', arm, { once: true });
  return arm;
}

/**
 * Runs a long-lived entry (`adhd-policy-mcp`, `adhd-policy-http`) and turns a
 * start-up failure into one stderr line and the exit code `CLI_EXIT_CODE`
 * assigns it (invalid input 2, anything else 1) instead of an uncaught
 * rejection with a stack trace.
 */
export async function runEntry(start: () => Promise<void>): Promise<void> {
  try {
    await start();
  } catch (error) {
    process.exitCode = reportFailure(error, {
      stderr: (text) => void process.stderr.write(text),
    });
  }
}
