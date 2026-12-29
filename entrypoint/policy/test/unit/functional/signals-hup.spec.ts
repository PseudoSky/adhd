/**
 * guards: a long-lived policy server dies on SIGHUP without closing its transport
 * tier: S
 * cites: stderr and signal lifecycle audit, 2026-12
 */
import { describe, expect, it } from 'vitest';
import { installAbortOnSignals } from '../../../src/wrapper/signals';

describe('installAbortOnSignals', () => {
  it.each(['SIGHUP', 'SIGINT', 'SIGTERM'] as const)('aborts on %s', (sig) => {
    const signal = installAbortOnSignals();
    process.emit(sig, sig);
    expect(signal.aborted).toBe(true);
  });
});
