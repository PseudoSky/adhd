/**
 * guards: the scaffold loses its help or version output, or reports a successful validation without running tests.
 * tier: S
 * cites: PseudoSky/adhd#39, scaffold CLI help, version, and unsupported-command exit status.
 * red run: changing the unsupported-command exit status to 0 in an isolated copy failed the validation assertion (expected 2, received 0).
 */
import { describe, expect, it } from 'vitest';
import { runCli } from '../../src/index';

function invoke(args: readonly string[]) {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const exitCode = runCli(args, {
    version: () => '0.0.1',
    stdout: (message) => stdout.push(message),
    stderr: (message) => stderr.push(message),
  });

  return { exitCode, stdout: stdout.join(''), stderr: stderr.join('') };
}

describe('affected CLI scaffold', () => {
  it('prints help for --help and for an empty invocation', () => {
    expect(invoke([])).toEqual(invoke(['--help']));
    expect(invoke(['--help'])).toEqual({
      exitCode: 0,
      stdout: expect.stringContaining('Usage: affected'),
      stderr: '',
    });
  });

  it('prints its version', () => {
    expect(invoke(['--version'])).toEqual({
      exitCode: 0,
      stdout: '0.0.1\n',
      stderr: '',
    });
  });

  it('refuses to report a validation success before execution is implemented', () => {
    expect(invoke(['run', '--adapter', 'vitest'])).toEqual({
      exitCode: 2,
      stdout: '',
      stderr: expect.stringContaining('command unavailable'),
    });
  });
});
