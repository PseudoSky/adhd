/**
 * migrate.ts — Schema version migration for dag.json documents.
 */
import { isPlanStateMachineDag } from './shape.js';

interface MigrationStep {
  from: number;
  to: number;
  apply: (dag: Record<string, unknown>) => void;
}

const MIGRATIONS: MigrationStep[] = [
  {
    from: 2,
    to: 3,
    apply: (dag) => {
      if (!dag['milestones'] && dag['nodes']) {
        dag['milestones'] = dag['nodes'];
        delete dag['nodes'];
      }
      const ops = dag['operations'];
      if (ops && typeof ops === 'object' && !Array.isArray(ops))
        dag['operations'] = Object.values(ops as Record<string, unknown>);
    },
  },
  {
    from: 3,
    to: 4,
    apply: (dag) => {
      if (
        !dag['providers'] ||
        Object.keys(dag['providers'] as object).length === 0
      )
        dag['providers'] = {
          Haiku: {
            type: 'claudecli',
            model_id: 'claude-haiku-4-5',
            env_secret: null,
            base_url: null,
            timeout_ms: 60000,
            retry_config: {
              retries: 3,
              min_timeout: 1000,
              max_timeout: 30000,
              factor: 2,
            },
          },
          Sonnet: {
            type: 'claudecli',
            model_id: 'claude-sonnet-4-5',
            env_secret: null,
            base_url: null,
            timeout_ms: 120000,
            retry_config: {
              retries: 3,
              min_timeout: 1000,
              max_timeout: 30000,
              factor: 2,
            },
          },
          Opus: {
            type: 'claudecli',
            model_id: 'claude-opus-4-5',
            env_secret: null,
            base_url: null,
            timeout_ms: 300000,
            retry_config: {
              retries: 3,
              min_timeout: 1000,
              max_timeout: 30000,
              factor: 2,
            },
          },
        };
      if (
        !dag['effort_max_tokens'] ||
        Object.keys(dag['effort_max_tokens'] as object).length === 0
      )
        dag['effort_max_tokens'] = {
          low: 1024,
          medium: 4096,
          high: 8192,
          xhigh: 16384,
          max: 32768,
        };
      if (!dag['optimization'])
        dag['optimization'] = {
          sentinel_fanout: {
            enabled: true,
            write_multiplier: 1.25,
            read_multiplier: 0.1,
            hit_probability: 0.9,
          },
          b_per_tier: { Haiku: 8000, Sonnet: 15000, Opus: 27000 },
          context_window_per_tier: { Haiku: 16000, Sonnet: 16000, Opus: 32000 },
          context_window_override: null,
          b_override: null,
        };
      let ops: unknown[] = [];
      if (Array.isArray(dag['operations'])) {
        ops = dag['operations'] as unknown[];
      } else if (dag['operations'] && typeof dag['operations'] === 'object') {
        ops = Object.values(dag['operations'] as Record<string, unknown>);
      }
      for (const op of ops) {
        if (typeof op === 'object' && op !== null) {
          const o = op as Record<string, unknown>;
          if (o['type'] === undefined) o['type'] = 'generative';
          if (o['criteria'] === undefined) o['criteria'] = [];
          if (o['tool'] === undefined) o['tool'] = null;
          if (o['args'] === undefined) o['args'] = null;
        }
      }
    },
  },
  {
    from: 4,
    to: 5,
    apply: (dag) => {
      // v4 -> v5 (D-G(1)): `providers` entries move from the dispatch-only
      // snake_case ProviderConfig to the shared camelCase PartialBinding.
      const providers = dag['providers'];
      if (providers && typeof providers === 'object') {
        const map = providers as Record<string, unknown>;
        for (const [tier, entry] of Object.entries(map)) {
          map[tier] = migrateProviderEntry(entry);
        }
      }
    },
  },
];

/** The dag.json schema version this package reads and writes. */
export const CURRENT_DAG_SCHEMA_VERSION = 5;

/**
 * Convert one v4 snake_case provider entry (`type`, `model_id`, `env_secret`,
 * `base_url`, `timeout_ms`, `retry_config{retries,min_timeout,max_timeout,
 * factor}`) to a camelCase `PartialBinding`. Idempotent: an entry that is
 * already a binding (no snake_case keys) is returned unchanged. `null` legacy
 * fields are dropped (a binding field is absent, not null).
 *
 * `model_id` becomes `modelRef` verbatim — v4 stored wire strings
 * (`claude-sonnet-4-5`), which stay valid refs until D-G(2) resolves refs
 * through the provider registry at construction time.
 */
function migrateProviderEntry(entry: unknown): unknown {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return entry;
  const old = entry as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  const legacy = ['type', 'model_id', 'env_secret', 'base_url', 'timeout_ms', 'retry_config'];
  // Carry over any key that is not a legacy key (already-migrated fields).
  for (const [k, v] of Object.entries(old)) if (!legacy.includes(k)) out[k] = v;
  if (old['type'] != null) out['providerType'] = old['type'];
  if (old['model_id'] != null) out['modelRef'] = old['model_id'];
  if (old['env_secret'] != null) out['env'] = { secret: old['env_secret'] };
  if (old['base_url'] != null) out['baseURL'] = old['base_url'];
  if (old['timeout_ms'] != null) out['timeoutMs'] = old['timeout_ms'];
  const rc = old['retry_config'];
  if (rc && typeof rc === 'object') {
    const r = rc as Record<string, unknown>;
    out['retryConfig'] = {
      retries: r['retries'],
      minTimeout: r['min_timeout'],
      maxTimeout: r['max_timeout'],
      factor: r['factor'],
    };
  }
  return out;
}

/**
 * Bring a parsed dag.json of any known older `schema_version` up to
 * {@link CURRENT_DAG_SCHEMA_VERSION}, in place. A document already at (or
 * above) the current version is untouched. Called by every dag read path.
 */
export function upgradeDagToCurrent(dag: Record<string, unknown>): void {
  const from = dag['schema_version'];
  if (typeof from !== 'number' || from >= CURRENT_DAG_SCHEMA_VERSION) return;
  // A plan-state-machine plan is not a dispatch DAG: renaming its `nodes` to
  // `milestones` would erase the one signal that says what the file is.
  if (isPlanStateMachineDag(dag)) return;
  migrateDag(from, CURRENT_DAG_SCHEMA_VERSION, dag);
}

export function migrateDag(
  fromVersion: number,
  toVersion: number,
  dag: Record<string, unknown>
): void {
  if (fromVersion === toVersion) return;
  let current = fromVersion;
  for (const step of [...MIGRATIONS].sort((a, b) => a.from - b.from)) {
    if (step.from === current) {
      step.apply(dag);
      current = step.to;
      if (current === toVersion) {
        dag['schema_version'] = toVersion;
        return;
      }
    }
  }
  throw new Error(
    `migrateDag: no path from v${fromVersion} to v${toVersion}. Available: [${MIGRATIONS.map(
      (m) => `v${m.from}→v${m.to}`
    ).join(', ')}]`
  );
}
