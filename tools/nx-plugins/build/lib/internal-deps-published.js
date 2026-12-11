'use strict';
/**
 * internal-deps-published.js — the per-package form of the ordering guarantee the `publish → <dep>:publish` graph
 * edge used to give (BUG-RELEASE-ATOMICITY-DEP-RANGE-AHEAD-OF-TARGET-PUBLISH-001).
 *
 * Before a package is published, every internal `@adhd/*` dependency range in its dist manifest must be satisfied
 * by a version `published-state.json` records as on the registry. A dependent whose range points at a version that
 * is not yet published is refused, whatever order the caller ran things in, instead of shipping an uninstallable
 * package. The cache is authoritative for every package it records: `publish` writes the state through after each
 * confirmed publish, so a dependency published earlier in the same run is already visible here.
 *
 * A dependency the cache does not record is not necessarily unpublished. `@adhd/*` packages that live outside this
 * workspace (no workspace project, never versioned here) never get a cache entry. When the caller supplies
 * `registryVersions`, a cache miss is answered by the registry instead: the range passes if any published version
 * satisfies it. Without that option the function stays zero-network and a cache miss is reported.
 */
const semver = require('semver');

const FIELDS = ['dependencies', 'peerDependencies', 'optionalDependencies'];
const SCOPE = '@adhd/';

/**
 * @param {{ dependencies?: object, peerDependencies?: object, optionalDependencies?: object }} manifest dist manifest
 * @param {Record<string, {version?: string}>} state published-state.json contents
 * @param {{ registryVersions?: (dep: string) => string[] }} [opts] `registryVersions` answers a cache miss with the
 *   versions the registry holds for `dep` (`[]` when none or unknown)
 * @returns {Array<{ field: string, dep: string, range: string, published: string|null }>} unsatisfied internal ranges
 */
function unpublishedInternalDeps(manifest, state, opts = {}) {
  const out = [];
  for (const field of FIELDS) {
    for (const [dep, range] of Object.entries((manifest && manifest[field]) || {})) {
      if (!dep.startsWith(SCOPE)) continue;
      // `workspace:` and wildcard ranges carry no ordering requirement; anything else must be satisfied.
      if (typeof range !== 'string' || range === '*' || range === '' || range.startsWith('workspace:')) continue;
      const published = state && state[dep] && state[dep].version ? state[dep].version : null;
      if (published) {
        if (!semver.satisfies(published, range, { includePrerelease: true })) out.push({ field, dep, range, published });
        continue;
      }
      if (typeof opts.registryVersions === 'function') {
        const versions = opts.registryVersions(dep) || [];
        if (versions.some((v) => semver.satisfies(v, range, { includePrerelease: true }))) continue;
      }
      out.push({ field, dep, range, published: null });
    }
  }
  return out;
}

/** One-line operator message naming each unsatisfied range and the fix. */
function formatUnpublished(name, version, missing) {
  const lines = missing.map(
    (m) => `  ${m.field}.${m.dep} ${m.range} — registry has ${m.published ? m.published : 'no recorded version'}`
  );
  return (
    `publish: refusing ${name}@${version}: ${missing.length} internal range(s) are ahead of what is published ` +
    `(BUG-RELEASE-ATOMICITY-DEP-RANGE-AHEAD-OF-TARGET-PUBLISH-001):\n${lines.join('\n')}\n` +
    `Publish the dependency first (dependency-first order is what \`pnpm release\` runs), then re-run this publish.`
  );
}

module.exports = { unpublishedInternalDeps, formatUnpublished };
