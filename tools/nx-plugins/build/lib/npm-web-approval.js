'use strict';
/**
 * Runs an npm command and, when npm asks for the account to be approved on the web, answers the link with a stored
 * passkey through `stealth-search auth`. Without that CLI there is nothing to answer with, and callers run npm as usual.
 */
const { spawn, spawnSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const {
  cpSync,
  existsSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} = require('node:fs');
const { join } = require('node:path');

const SHIM = join(__dirname, 'npm-force-tty.cjs');
// npm's security-key page needs this button pressed before it asks for the key. Override if npm redesigns the page.
const DEFAULT_CLICK =
  '#main > div:nth-of-type(2) > section:nth-of-type(1) > div:nth-of-type(1) > button:nth-of-type(1)';
// The page also offers to stop asking for a few minutes ("Do not challenge … for the next 5 minutes"). Ticking it lets
// the other publishes of a release through without a ceremony each. No box, no change in behaviour.
const DEFAULT_CHECK = '#cooldownOptin_didOptForCooldown';
const DEFAULT_CHECK_LABEL = 'Do not challenge';
// A CLI built before the check flags refuses them before it opens anything.
const CHECK_UNKNOWN = /HOST_FLAG_INVALID: --check/;
const LINK = /Authenticate your account at:\s+(https?:\/\/\S+)/;
const APPROVE_TIMEOUT_MS = 120000;

const PROJECT = 'entrypoint/stealth-search';
// A private copy of the CLI: the project's own `build` empties its dist, which a release runs just before publishing.
const SNAPSHOT = `${PROJECT}/tmp/approval-cli`;

const inCi = (env) => Boolean(env.CI) && env.CI !== 'false';

// Written into the snapshot: which build of the project it was compiled from.
const STAMP = '.built-from';

function hashOf(dir) {
  const hash = createHash('sha256');
  for (const name of readdirSync(dir, { recursive: true }).sort()) {
    const path = join(dir, name);
    if (statSync(path).isFile()) hash.update(name).update(readFileSync(path));
  }
  return hash.digest('hex');
}

/** True when the built project differs from the one the snapshot was compiled from. No build to compare: false. */
function isStale(workspaceRoot) {
  const dist = join(workspaceRoot, PROJECT, 'dist');
  const stamp = join(workspaceRoot, SNAPSHOT, STAMP);
  if (!existsSync(join(dist, 'api.d.ts'))) return false;
  return !existsSync(stamp) || readFileSync(stamp, 'utf8') !== hashOf(dist);
}

/**
 * Compile the CLI into the snapshot. The project and its dependencies must already be built: the CLI reads the
 * declarations and package.json that \`build\` leaves in dist, so the snapshot starts as a copy of it. Written beside the target and
 * renamed, so a publish running in parallel never sees half a copy. @returns {boolean}
 */
function buildApprovalCli(workspaceRoot, env = process.env) {
  const dist = join(workspaceRoot, PROJECT, 'dist');
  if (inCi(env) || !existsSync(join(dist, 'api.d.ts'))) return false;
  const final = join(workspaceRoot, SNAPSHOT);
  const next = `${final}.${process.pid}`;
  const run = (args) =>
    spawnSync(process.execPath, args, {
      cwd: workspaceRoot,
      stdio: ['ignore', 'inherit', 'inherit'],
    }).status === 0;
  rmSync(next, { recursive: true, force: true });
  cpSync(dist, next, { recursive: true });
  const built =
    run([
      'node_modules/typescript/bin/tsc',
      '-p',
      `${PROJECT}/tsconfig.build-bin.json`,
      '--outDir',
      next,
      '--rootDir',
      PROJECT,
      '--baseUrl',
      PROJECT,
      '--composite',
      'false',
      '--noEmitOnError',
    ]) && run([`${PROJECT}/scripts/bake-operations.mjs`, next]);
  if (built) {
    writeFileSync(join(next, STAMP), hashOf(dist));
    rmSync(final, { recursive: true, force: true });
    try {
      renameSync(next, final);
    } catch {
      // Another publish put its copy there first; that one serves.
    }
  }
  rmSync(next, { recursive: true, force: true });
  return existsSync(join(final, 'bin/cli.js'));
}

/** The CLI that answers approval links, built if absent or stale; null when there is none. Local releases only. */
function approvalCli(workspaceRoot, env = process.env) {
  if (inCi(env)) return null;
  if (env.ADHD_NPM_APPROVE_CLI)
    return existsSync(env.ADHD_NPM_APPROVE_CLI)
      ? env.ADHD_NPM_APPROVE_CLI
      : null;
  const cli = join(workspaceRoot, SNAPSHOT, 'bin/cli.js');
  // A rebuild that fails leaves the old snapshot, which still answers.
  if (!existsSync(cli) || isStale(workspaceRoot))
    buildApprovalCli(workspaceRoot, env);
  return existsSync(cli) ? cli : null;
}

function answer(cli, url, env, { check = true } = {}) {
  const args = [
    cli,
    'auth',
    url,
    '--click',
    env.ADHD_NPM_APPROVE_CLICK || DEFAULT_CLICK,
    ...(check
      ? [
          '--check',
          env.ADHD_NPM_APPROVE_CHECK || DEFAULT_CHECK,
          '--check-label',
          env.ADHD_NPM_APPROVE_CHECK_LABEL || DEFAULT_CHECK_LABEL,
        ]
      : []),
    '--timeout-ms',
    String(APPROVE_TIMEOUT_MS),
  ];
  return new Promise((resolve) => {
    let out = '';
    let err = '';
    const child = spawn(process.execPath, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      env,
    });
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (err += d));
    child.on('error', (e) => resolve({ ok: false, detail: e.message }));
    child.on('close', () => {
      let result;
      try {
        result = JSON.parse(out);
      } catch {
        if (check && CHECK_UNKNOWN.test(err))
          return resolve(answer(cli, url, env, { check: false }));
        return resolve({
          ok: false,
          detail: err.trim().slice(-600) || 'auth printed no result',
        });
      }
      // Says whether the default selector still matches npm's page.
      if (result.checkbox)
        console.error(
          `publish: approval cooldown checkbox: ${result.checkbox}`,
        );
      const { lockWaitMs } = result;
      if (result.outcome === 'signed') return resolve({ ok: true, lockWaitMs });
      // The page's buttons and their selectors are what ADHD_NPM_APPROVE_CLICK needs if npm's page differs.
      const controls = ((result.page && result.page.controls) || [])
        .map((c) => `\n  ${c.text}: ${c.selector}`)
        .join('');
      resolve({
        ok: false,
        lockWaitMs,
        detail: `${result.outcome}: ${result.hint || ''} (page: ${(result.page && result.page.title) || result.finalUrl})${controls}`,
      });
    });
  });
}

/**
 * @returns {Promise<{status: number, stderr: string, approval?: {ms: number, lockWaitMs?: number}}>} the shape of the
 *   spawnSync result the executor reads, plus how long an approval took and, if the CLI says, how much of it was spent
 *   waiting its turn. Durations only: never the link.
 */
function runNpmWithApproval(args, { cli, env = process.env }) {
  const npmEnv = {
    ...env,
    npm_config_browser: 'false',
    npm_config_color: 'false',
    npm_config_progress: 'false',
    NODE_OPTIONS: `${env.NODE_OPTIONS || ''} --require "${SHIM}"`.trim(),
  };
  return new Promise((resolve) => {
    const npm = spawn('npm', args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: npmEnv,
    });
    let stdout = '';
    let stderr = '';
    let approval = null;
    let timing;
    npm.stdout.on('data', (d) => {
      process.stdout.write(d);
      stdout += d;
      const link = !approval && LINK.exec(stdout);
      if (!link) return;
      console.error(
        'publish: npm asked for approval; answering it with the stored passkey',
      );
      // auth runs with the caller's environment, not npm's.
      const asked = Date.now();
      approval = answer(cli, link[1], env).then((r) => {
        timing = {
          ms: Date.now() - asked,
          ...(Number.isFinite(r.lockWaitMs)
            ? { lockWaitMs: r.lockWaitMs }
            : {}),
        };
        // npm polls its link for as long as it is allowed to; an unanswered one would hang the release.
        if (!r.ok) npm.kill();
        return r;
      });
    });
    npm.stderr.on('data', (d) => (stderr += d));
    npm.on('error', (e) => resolve({ status: 1, stderr: e.message }));
    npm.on('close', async (code) => {
      const r = approval ? await approval : null;
      if (r && !r.ok)
        stderr += `\npublish: the passkey approval failed: ${r.detail}\n`;
      resolve({
        status: code === null ? 1 : code,
        stderr,
        ...(timing ? { approval: timing } : {}),
      });
    });
  });
}

module.exports = {
  approvalCli,
  buildApprovalCli,
  runNpmWithApproval,
  DEFAULT_CLICK,
  DEFAULT_CHECK,
  DEFAULT_CHECK_LABEL,
};
