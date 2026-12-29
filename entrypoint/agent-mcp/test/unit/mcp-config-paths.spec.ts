/**
 * Test-per-AC for backlog b94fe805 + 5c51eeb6 + 7acc68c1: the repo `.mcp.json` entry must open the
 * canonical shared registry and operational DBs.
 *
 * The entry carries no override: a committed absolute path names one developer's home, and a
 * `${HOME}` literal is banned (backlog 263ee45f, mcpjson-registration.spec.ts). The server resolves
 * both stores zero-config. These fail if an override is added that points anywhere else.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { resolveFlatLegacyDbPath } from '../../src/db/migrate-legacy.js';

const mcpJsonPath = fileURLToPath(
  new URL('../../../../.mcp.json', import.meta.url),
);

interface IMcpDoc {
  mcpServers: Record<string, { env?: Record<string, string> }>;
}

function registryOverride(): string | undefined {
  const doc = JSON.parse(readFileSync(mcpJsonPath, 'utf8')) as IMcpDoc;
  return doc.mcpServers['agent-mcp-published']?.env?.[
    'ADHD_AGENT_REGISTRY_DB_PATH'
  ];
}

function operationalOverride(): string | undefined {
  const doc = JSON.parse(readFileSync(mcpJsonPath, 'utf8')) as IMcpDoc;
  return doc.mcpServers['agent-mcp-published']?.env?.[
    'ADHD_AGENT_DATABASE_PATH'
  ];
}

const CANONICAL_REGISTRY_DB = join(
  homedir(),
  '.adhd',
  'agent-registry',
  'production',
  'data',
  'registry.db',
);

/** The canonical namespaced operational store the code declares: config.ts's
 *  `dirs.data.scope:'global'` pin + `files.db` leaf, db/client.ts's zero-config
 *  fallback (`operationalEnv.files.db`). */
const CANONICAL_OPERATIONAL_DB = join(
  homedir(),
  '.adhd',
  'agent-mcp',
  'production',
  'data',
  'agents.db',
);

describe('.mcp.json registry override (b94fe805, 5c51eeb6)', () => {
  it('AC1: the entry resolves the canonical agent-registry DB', () => {
    const value = registryOverride() ?? CANONICAL_REGISTRY_DB;
    expect(value).toMatch(
      /\.adhd\/agent-registry\/production\/data\/registry\.db$/,
    );
  });

  it('AC2: it does NOT point at the non-canonical schema-only agent-mcp/registry.db', () => {
    const value = registryOverride();
    expect(value ?? CANONICAL_REGISTRY_DB).not.toMatch(
      /agent-mcp\/registry\.db$/,
    );
  });
});

describe('.mcp.json operational override (7acc68c1)', () => {
  it('AC1: the entry resolves the canonical namespaced operational store', () => {
    expect(operationalOverride() ?? CANONICAL_OPERATIONAL_DB).toBe(
      CANONICAL_OPERATIONAL_DB,
    );
  });

  it('AC2: it is NOT the flat legacy path (~/.adhd/agent-mcp/agents.db)', () => {
    const value = operationalOverride() ?? CANONICAL_OPERATIONAL_DB;
    expect(value).not.toBe(resolveFlatLegacyDbPath());
    expect(value).not.toMatch(/\.adhd\/agent-mcp\/agents\.db$/);
  });

  it("AC3: db/client.ts's resolution expression (config.db.path ?? files.db) is canonical", () => {
    // Mirrors the real resolver: db/client.ts opens `path.resolve(config.db.path
    // ?? files.db)`. `config.db.path` is any .mcp.json override (the env layer
    // wins), and the zero-config fallback (`operationalEnv.files.db`) resolves to
    // the same canonical path (proven against the real singleton in
    // config.scope-resolution.test.ts), so the resolved operational DB path is
    // canonical whether the override is present or dropped.
    const resolved = resolve(operationalOverride() ?? CANONICAL_OPERATIONAL_DB);
    expect(resolved).toBe(CANONICAL_OPERATIONAL_DB);
    expect(
      resolved.endsWith(join('agent-mcp', 'production', 'data', 'agents.db')),
    ).toBe(true);
  });
});
