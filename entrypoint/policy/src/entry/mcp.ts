import { startPolicyMcp } from '../wrapper/mount';
import { boundStderr, runEntry } from '../wrapper/run-entry';
import { installAbortOnSignals } from '../wrapper/signals';

const signal = installAbortOnSignals();
const release = boundStderr(signal);
// stdin EOF ends the server without aborting the signal, so arm the bound then too.
process.stdin.once('end', release);

runEntry(() => startPolicyMcp({ signal })).catch((error: unknown) => {
  process.stderr.write(
    `adhd-policy: ${error instanceof Error ? error.message : String(error)}\n`,
  );
  process.exitCode = 1;
});
