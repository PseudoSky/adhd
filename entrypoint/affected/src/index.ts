interface CliOutput {
  readonly version: () => string;
  readonly stdout: (message: string) => void;
  readonly stderr: (message: string) => void;
}

const help = `Usage: affected [--help | --version]

Entrypoint scaffold for affected test planning and verification.
Test validation commands are not available in this scaffold.
`;

export function runCli(args: readonly string[], output: CliOutput): number {
  if (args.length === 0 || (args.length === 1 && args[0] === '--help')) {
    output.stdout(help);
    return 0;
  }
  if (args.length === 1 && args[0] === '--version') {
    output.stdout(`${output.version()}\n`);
    return 0;
  }

  output.stderr(
    'affected: command unavailable in this scaffold. See --help.\n',
  );
  return 2;
}
