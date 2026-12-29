## 1.0.22 (2026-12-28)

### 🩹 Fixes

- `serve` closes and exits 0 on SIGHUP

### ❤️ Thank You

- pseudosky

## 1.0.21 (2026-12-27)

### 🩹 Fixes

- **backlog:** `serve --transport mcp` and `both`: the server now exits on SIGTERM while its client keeps stdin open ([aa34c2469](https://github.com/PseudoSky/adhd/commit/aa34c2469)) (inlined apigen-plugin-mcp)

### ❤️ Thank You

- pseudosky

## 1.0.20 (2026-10-22)

### 🩹 Fixes

- **apigen-engine-runtime:** a closed or unread stderr no longer hangs the process (inlined logger) ([3e5d9a147](https://github.com/PseudoSky/adhd/commit/3e5d9a147))
- **deps:** require sox-telemetry 0.4.4 ([3c58801c3](https://github.com/PseudoSky/adhd/commit/3c58801c3))

## Unreleased

### 🩹 Fixes

- **backlog:** `--namespace sandbox` and `--namespace test` no longer alias the production store. When `ADHD_BACKLOG_DATABASE_PATH` pointed outside the namespace's own data directory, the override silently won over the isolated root, so `sandbox-path` reported an isolated-looking root while every read and write landed in production. Such a run now exits non-zero with an `invalid_argument` envelope before any store is opened; an override inside the namespace data directory is still honoured (8c5a3ba5). `nonProductionDbOverrideEscape` in `src/env.ts` is the check.
- **backlog:** `lookup` on a superseded issue uid (or unique prefix) now returns the live chain head in `redirect.uid` and an additive `forwardedFrom` echoing the uid supplied, instead of redirecting to the stale uid that `get` then refuses; a prefix matching a superseded node and its own head resolves to the head. `get` and every write verb are unchanged and still answer `conflict` naming the live uid (68175e51-9eda-459c-bc23-6bba2b4c7707).

## 1.0.19 (2026-10-21)

### 🚀 Features

- **backlog:** add remove-note verb ([4e33bbe4](https://github.com/PseudoSky/adhd/commit/4e33bbe4))

### 🩹 Fixes

- **backlog:** re-anchor CONTRACT.md NoteNotFoundError/NoteRemovalNotPermittedError line refs after merge ([d3b216bc](https://github.com/PseudoSky/adhd/commit/d3b216bc))
- **backlog:** honest remove-note identity model, verb counts and surface docs ([588e99c8](https://github.com/PseudoSky/adhd/commit/588e99c8))
- **nx-test:** review corrections for the repo-wide spawn-isolation guard (0945d1b9) ([1a92065c](https://github.com/PseudoSky/adhd/commit/1a92065c))

### ❤️ Thank You

- pseudosky

## 1.0.18 (2026-10-19)

### 🩹 Fixes

- **backlog:** stop the CLI trace from overwriting the sox log level ([fd9e2755](https://github.com/PseudoSky/adhd/commit/fd9e2755))
- **backlog:** make the CLI stderr check real and correct the output-stream contract ([5ab84154](https://github.com/PseudoSky/adhd/commit/5ab84154))
- **backlog:** compare timeline window by parsed instant and validate cursor since ([2c911586](https://github.com/PseudoSky/adhd/commit/2c911586))
- **backlog:** reject explicit null for open-curve.at and tighten timeline since ([333c2407](https://github.com/PseudoSky/adhd/commit/333c2407))
- **backlog:** reject explicit null for defaulted inputs and fix timeline window cursor ([c4843264](https://github.com/PseudoSky/adhd/commit/c4843264))
- **backlog:** route CLI logs through sox telemetry and make optional inputs optional ([024eb38c](https://github.com/PseudoSky/adhd/commit/024eb38c))
- **backlog:** verify citations against the repo that contains the cited path ([54ed7139](https://github.com/PseudoSky/adhd/commit/54ed7139))
- **backlog:** with-dist-lock resolves its child via node_modules/.bin ([b038b4df](https://github.com/PseudoSky/adhd/commit/b038b4df))

### ❤️ Thank You

- pseudosky

## 1.0.17 (2026-10-15)

### 🚀 Features

- **test:** G9 test header and tier check, wired into pre-push, CI and the gate table (595965cc T34) ([f69c3f6e](https://github.com/PseudoSky/adhd/commit/f69c3f6e))

### 🩹 Fixes

- **test:** blind-review findings on G12, G4, the gate table and the cache inputs (595965cc) ([b4bbd215](https://github.com/PseudoSky/adhd/commit/b4bbd215))
- **test:** engine-driven gate specs are todo against ca23e252 in CI, G1 argv is tested, the T35 e2e carries a header (595965cc) ([df5094ec](https://github.com/PseudoSky/adhd/commit/df5094ec))

### ❤️ Thank You

- pseudosky

## 1.0.16 (2026-10-11)

This was a version bump only for backlog to align it with other projects, there were no code changes.

## 1.0.15 (2026-10-10)

This was a version bump only for backlog to align it with other projects, there were no code changes.

## Unreleased

### 🚀 Features

- **backlog:** `adhd-backlog get <uid>` works as sugar for `get --input '{"uid":"<uid>"}'` (full uid or 8+ hex prefix); any other positional after a verb now fails with `invalid_argument` (exit 2) and prints that verb's exact working `--input` invocation instead of the bare `Unexpected positional argument` (4d24f105 AC10.2)

### 🩹 Fixes

- **backlog:** opening the store now unlinks planted symlink / hard-link sidecars (`-wal`, `-shm`, `-journal`, `-tshm*`, `.sox-lease.d`) next to the DB instead of operating through them. A sandboxed shell that can write the data dir could plant a `-wal` symlink and make the next unsandboxed `adhd-backlog` run truncate a file outside the sandbox (measured 7 bytes -> 0). The main DB file is never touched (515a2b50 SEC-F2).
- **backlog:** the 86 KB `skill/SKILL.md` that every agent `cat`-ed whole is split: `SKILL.md` is now a ~3 KB quick reference (test-enforced <= 6 KB, every documented command line is executed against the built CLI) and the long-form reference moved, unabridged, to `skill/REFERENCE.md`, which `install-skill`/`install` now ship alongside it. The quick reference's examples are corrected to use a real `by` identity (`"claude:1"`, not a bare role word) (4d24f105 AC10.1)

## 1.0.14 (2026-10-09)

This was a version bump only for backlog to align it with other projects, there were no code changes.

## 1.0.13 (2026-10-09)

This was a version bump only for backlog to align it with other projects, there were no code changes.

## 1.0.12 (2026-10-08)

### 🚀 Features

- **backlog:** spec-append mode amend|replace (a9966c3f, P7-L-AC006..AC011, AC018) ([c2021f53](https://github.com/PseudoSky/adhd/commit/c2021f53))

### 🩹 Fixes

- **backlog:** unify store-adapter consumers on adapter 0.13.3 / turso 0.8.2 (4b7fd623) ([6cfe7058](https://github.com/PseudoSky/adhd/commit/6cfe7058))
- **backlog:** spec-append replace with no existing spec revision is invalid_argument (f612389c AC1/AC2) ([76466bb0](https://github.com/PseudoSky/adhd/commit/76466bb0))

### ❤️ Thank You

- pseudosky

## 1.0.11 (2026-10-08)

This was a version bump only for backlog to align it with other projects, there were no code changes.

## 1.0.10 (2026-10-07)

### 🚀 Features

- **backlog:** query projection byCitationPath equal to the O(n) reference walk (7e5469d3 B-AC10) ([bd1f9a1a](https://github.com/PseudoSky/adhd/commit/bd1f9a1a))
- **backlog:** sessions, append-only op-event log, persisted claim reservations, reservations/sessions views, timeline verb, spec fragment read (46cf1086 B-AC1..4, 91a8c640 B-AC5..7, 34b69c69 B-AC9) ([073d68a3](https://github.com/PseudoSky/adhd/commit/073d68a3))
- **backlog:** membership backfill upgrade + runner with production guard; orphaned-parent rollup flag and view; registry-orphans identity detector (e54bd58b A-AC5, 7a78312c/0b0df8f3 A-AC9, 39799f8e A-AC12 code) ([165c8b61](https://github.com/PseudoSky/adhd/commit/165c8b61))
- **backlog:** SUPERSEDED reason enum + supersededBy edge in the transition tx; reasonless stays additive with a warning (7ef53d55 A-AC6/7/8 code) ([3ada7d88](https://github.com/PseudoSky/adhd/commit/3ada7d88))
- **backlog:** n:m in_component membership with a single primary owner; primaryOwner/memberships get fields; memberOfProject/memberOfComponent filters; spec fragment reader (e54bd58b A-AC5, 34b69c69 reader) ([a3a0f7ae](https://github.com/PseudoSky/adhd/commit/a3a0f7ae))
- **backlog:** citation gate checks existence, not membership; verification outcome persisted and returned (050ea18f A-AC1..4, 8392a07c A-AC14) ([89a1689a](https://github.com/PseudoSky/adhd/commit/89a1689a))
- **backlog:** ambiguous_reference carries candidates on every uid verb; spec-check/merge-project/rm-project resolve prefixes; write-path stale refusal names the head (3a4a0405 A-AC10) ([04f558fc](https://github.com/PseudoSky/adhd/commit/04f558fc))
- **backlog:** typed ActorMismatchError for transition/renew by a non-holder (65029970 A-AC11). Client-visible: callers that branched on `conflict` for a non-holder `transition` must now branch on `validation` plus `details.reason === "actor_mismatch"`; `claim` contention is still `conflict` ([908ff76d](https://github.com/PseudoSky/adhd/commit/908ff76d))

### 🩹 Fixes

- **backlog:** citation hashing is now streamed and capped at 64 MiB (additive resource safety): a larger target is persisted `unverified-with-reason` with the new `target-too-large` reason instead of being loaded whole; abstract `url:`/`registry:`/`query:` anchors keep persisting as `abstract-anchor-unchecked`; the vestigial always-empty default-external-roots function is removed with no change to default-root behaviour (82e2c109)

- **backlog:** SPEC-SET S02.T1 now states the SUPERSEDED `reason` is optional from the closed 5-member enum (unknown value is `invalid_argument`, reasonless succeeds with `superseded-without-reason`), matching the shipped additive ADR-0007 behaviour; mandatory `reason` would need an owner-approved breaking-list amendment (ADR-0006 D6) (7130d457)

- **backlog:** test-assertion guards with teeth, install verifies what it wrote, report artifacts free of machine-local constants (55ba4178, 5fd61857, 4a979cef, 2cf61846 B-AC11..13) ([456eda3e](https://github.com/PseudoSky/adhd/commit/456eda3e))
- **githooks:** scrub hook-exported GIT\_\* from spec git spawns and guard the real repo config (50e8c966) ([ee788e22](https://github.com/PseudoSky/adhd/commit/ee788e22))
- **backlog:** assert sandbox path never loads embeddings instead of a stopwatch (633cbaf6) ([b5c550f0](https://github.com/PseudoSky/adhd/commit/b5c550f0))
- **backlog:** pin deferred-downgrade stale-snapshot signature, correct misleading negative-control text (1687b889) ([dc55db4c](https://github.com/PseudoSky/adhd/commit/dc55db4c))
- **backlog:** escape user text in dedupe FTS query (cfa0ec44) ([13ce74f2](https://github.com/PseudoSky/adhd/commit/13ce74f2))
- **backlog:** derive e2e runner timeouts from the spawn budget (e2955e9f, d863b3ee) ([5bb8a9d5](https://github.com/PseudoSky/adhd/commit/5bb8a9d5))

### 🔥 Performance

- **backlog:** page-keyed getEdges reads in card assembly instead of whole-relation scans (e54afd3f) ([b82fc147](https://github.com/PseudoSky/adhd/commit/b82fc147))

### ❤️ Thank You

- pseudosky

## 1.0.9 (2026-10-06)

### 🚀 Features

- **backlog:** add remove/restore lifecycle + production-write gate (S02 AC14, cluster 8) ([1f86e1a1](https://github.com/PseudoSky/adhd/commit/1f86e1a1))

### 🩹 Fixes

- **backlog:** open the production-write gate for serve; close the transport test gap ([3a1ff7e4](https://github.com/PseudoSky/adhd/commit/3a1ff7e4))
- **backlog:** honor direction:"desc" for sort:"priority" (D3) + correct card.ts related comment (D1) ([1ff78e39](https://github.com/PseudoSky/adhd/commit/1ff78e39))

### 🔥 Performance

- **backlog:** batch edge pseudo-field reads in query (fix N+1) — 2267eaf9 ([b1f35e35](https://github.com/PseudoSky/adhd/commit/b1f35e35))

### ❤️ Thank You

- pseudosky

## 1.0.8 (2026-10-04)

### 🚀 Features

- **backlog:** rewire onto @adhd/sox-telemetry 0.4.1 and prove the six tracing tags on one record ([580399a7](https://github.com/PseudoSky/adhd/commit/580399a7))
- **apigen-plugin-tracing:** require serviceName and namespace backlog tracing as adhd ([8d18a082](https://github.com/PseudoSky/adhd/commit/8d18a082))
- **backlog:** tracing is now a required mount consumer of the fastify/MCP/CLI transports ([51e8b7bf](https://github.com/PseudoSky/adhd/commit/51e8b7bf))

### ❤️ Thank You

- pseudosky

## 1.0.6 (2026-09-29)

### 🚀 Features

- **backlog:** first-class citation verbs + one citation contract ([e46a0490](https://github.com/PseudoSky/adhd/commit/e46a0490))

### 🩹 Fixes

- **workspace:** restore the publish gate's heavy lane and canonicalise the gate ([45532731](https://github.com/PseudoSky/adhd/commit/45532731))
- **backlog:** drop banned prior-version/current-version tokens from the cross-repo attestation spec ([acf53458](https://github.com/PseudoSky/adhd/commit/acf53458))
- **backlog:** read verdict applies the write gate's close-predictor skip ([13e7c870](https://github.com/PseudoSky/adhd/commit/13e7c870))
- **backlog:** a terminal-scoped obligation gates the close, not the claim (demo 3.3) ([5db10040](https://github.com/PseudoSky/adhd/commit/5db10040))
- **backlog:** resolve a cross-repo anchor against the sibling project root that owns it (demo 2.4) ([068e554c](https://github.com/PseudoSky/adhd/commit/068e554c))

### ❤️ Thank You

- pseudosky

## 1.1.0 (2026-09-28)

### 🚀 Features

- **backlog:** deterministic dependent-weight tiebreak in view:"order" (C2 AC4) ([15dc77ba](https://github.com/PseudoSky/adhd/commit/15dc77ba))
- **backlog:** C6 verdict — derived actionability with reasons; claim refuses live blockers ([c0c0ea5c](https://github.com/PseudoSky/adhd/commit/c0c0ea5c))
- **backlog:** C5 closure gate — terminal transitions require satisfied obligations ([a49ec889](https://github.com/PseudoSky/adhd/commit/a49ec889))
- **backlog:** C10 — a spec is a revision of its ticket (store-citizen documents) ([02a969ba](https://github.com/PseudoSky/adhd/commit/02a969ba))
- **backlog:** C4 obligation — obligate/unobligate + closed predicate core ([72ddafbe](https://github.com/PseudoSky/adhd/commit/72ddafbe))
- **backlog:** C8 — closed primitives, readable catalogs, self-describing surface ([5e8cb041](https://github.com/PseudoSky/adhd/commit/5e8cb041))
- **backlog:** C3 attestation — attest/recheck, anchors, citation roots ([f675393b](https://github.com/PseudoSky/adhd/commit/f675393b))
- **backlog:** C9 cross-project similarity detection and reviewed linking ([f9e1eb96](https://github.com/PseudoSky/adhd/commit/f9e1eb96))
- **backlog:** D-A trustworthy service layer — readiness, config-drift gate, retry+breaker ([aa894690](https://github.com/PseudoSky/adhd/commit/aa894690))
- **backlog:** foundation — attestation/obligation node kinds + attests/has_obligation/satisfies edges (69632883) ([cc7eae49](https://github.com/PseudoSky/adhd/commit/cc7eae49))
- **backlog:** C1 reference — prefix resolution, redirect, merge/rm-project ([2780b433](https://github.com/PseudoSky/adhd/commit/2780b433))
- **backlog:** C7 honest envelopes, score provenance, bounded sub-collections, report ([8fa60ffd](https://github.com/PseudoSky/adhd/commit/8fa60ffd))
- **backlog:** C2 kind-scope — related exposes all rel types, order spans member kinds ([f02e8d23](https://github.com/PseudoSky/adhd/commit/f02e8d23))

### 🩹 Fixes

- **backlog:** collapse the kind case-fragments in the repair CLI, pin the transition-path refusal ([16b42095](https://github.com/PseudoSky/adhd/commit/16b42095))
- **backlog:** C10 spec discovery sees declared-kind SPECs, not only raw kind (603737c2) ([e4a6b51d](https://github.com/PseudoSky/adhd/commit/e4a6b51d))
- **backlog:** C10 reconcile discovers live kind:SPEC items, not only raw node kind ([9c87e1d4](https://github.com/PseudoSky/adhd/commit/9c87e1d4))
- **backlog:** C9 wire the cross-project structural second signal (A-side) ([c01ef514](https://github.com/PseudoSky/adhd/commit/c01ef514))
- **backlog:** D-A apply the resolved service.\* config (port/transport/host/resilience) ([4405e717](https://github.com/PseudoSky/adhd/commit/4405e717))
- **backlog:** rename create partOf input to dedupeExcludeUid (c5460239; 081facec) ([7584a847](https://github.com/PseudoSky/adhd/commit/7584a847))
- **backlog:** C1 lookup — match issue name, not body, so the registry is not shadowed ([46b3165d](https://github.com/PseudoSky/adhd/commit/46b3165d))
- **backlog:** C7 — reconcile \_score_kind doc/code vocabulary ([3c111d80](https://github.com/PseudoSky/adhd/commit/3c111d80))
- **backlog:** create dedupe excludes a declared parent + its part_of ancestors (c5460239) ([dfb5aca9](https://github.com/PseudoSky/adhd/commit/dfb5aca9))
- **backlog:** create dedupe gate fails closed, not open, on a degraded scan (BUG 4e8fce2a; cc2b5b87) ([04dd0283](https://github.com/PseudoSky/adhd/commit/04dd0283))

### ❤️ Thank You

- pseudosky

## 1.0.5 (2026-09-27)

### 🩹 Fixes

- **backlog:** lock-serialise the shared dist across build/e2e/test ([02a33e33](https://github.com/PseudoSky/adhd/commit/02a33e33))
- **backlog:** stop the catalog-invariant guard from gating writes ([dea2e476](https://github.com/PseudoSky/adhd/commit/dea2e476))
- **backlog:** scope e2e-lane serialization to the e2e config ([b441d93c](https://github.com/PseudoSky/adhd/commit/b441d93c))
- **nx-build:** make three verification gates actually fail when broken ([c4dc8ae0](https://github.com/PseudoSky/adhd/commit/c4dc8ae0))
- **backlog:** stop the catalog-invariant guard from aborting reads ([7c941505](https://github.com/PseudoSky/adhd/commit/7c941505))
- **backlog:** resolve uid prefixes with loud ambiguity refusal ([c9491ed4](https://github.com/PseudoSky/adhd/commit/c9491ed4))
- **backlog:** normalize ETL status vocabulary to canonical lowercase ([8809de97](https://github.com/PseudoSky/adhd/commit/8809de97))

### ❤️ Thank You

- pseudosky

## 1.0.4 (2026-09-27)

### 🩹 Fixes

- **backlog:** refuse a case-variant of a live catalog name at write time ([5da73f7b](https://github.com/PseudoSky/adhd/commit/5da73f7b))

### ❤️ Thank You

- pseudosky

## 1.0.3 (2026-09-27)

### 🚀 Features

- **backlog:** fail-loud status/priority catalog invariant guard ([1f0363d7](https://github.com/PseudoSky/adhd/commit/1f0363d7))

### 🩹 Fixes

- **backlog:** canonicalize status case-fragments to lowercase and priority to uppercase (D3) ([40fa9b54](https://github.com/PseudoSky/adhd/commit/40fa9b54))
- **backlog:** canonicalize status case-fragments to lowercase and priority to uppercase (D3) ([f4df9997](https://github.com/PseudoSky/adhd/commit/f4df9997))
- **backlog:** reject the MCP envelope shape on CLI --input with actionable guidance ([b313945c](https://github.com/PseudoSky/adhd/commit/b313945c))
- **backlog:** seed terminal status flag from a frozen reserved table at the mint source ([62ec232e](https://github.com/PseudoSky/adhd/commit/62ec232e))
- **backlog:** collapse status/priority case-fragment duplicates at the source (D3) ([1c9562c2](https://github.com/PseudoSky/adhd/commit/1c9562c2))
- **backlog:** repair status terminal-flag drift at the source (D1) ([781b0fe7](https://github.com/PseudoSky/adhd/commit/781b0fe7))

### ❤️ Thank You

- pseudosky

## 1.0.1 (2026-09-26)

### 🚀 Features

- **backlog:** skill §9 — hard rule to file a feature request when the tool is friction ([cf42c407](https://github.com/PseudoSky/adhd/commit/cf42c407))
- **backlog:** live embedding config + embedding-status verb ([#23](https://github.com/PseudoSky/adhd/pull/23))
- **backlog:** mount the three stats/rollup reads as apigen ops ([1859a5ae](https://github.com/PseudoSky/adhd/commit/1859a5ae))
- **backlog:** deliver the embedding funnel on the successor line ([b985215a](https://github.com/PseudoSky/adhd/commit/b985215a))
- **vite-plugins:** absorb perf/test-resolve-fix — test-time @adhd/\* source resolution ([3e344506](https://github.com/PseudoSky/adhd/commit/3e344506))

### 🩹 Fixes

- ⚠️ **apigen:** regenerate the ADR-0004 golden snapshot, add the MAJOR release note, clear the format gate ([1fea3c2f](https://github.com/PseudoSky/adhd/commit/1fea3c2f))
- **backlog:** mirror the optional store's additive probe type locally, decoupling the build from a lagging install ([c15c4cdf](https://github.com/PseudoSky/adhd/commit/c15c4cdf))
- **apigen:** ADR-0004 — MCP tool output is the flat content payload ([7896594d](https://github.com/PseudoSky/adhd/commit/7896594d))
- **backlog:** directory citation is E_VALIDATION, not a retryable E_IO; log raw E_IO cause (56a2133e) ([f538387c](https://github.com/PseudoSky/adhd/commit/f538387c))
- **backlog:** close the baked-IR freshness gate's transitive-import hole ([182ae496](https://github.com/PseudoSky/adhd/commit/182ae496))
- **backlog:** exclude the backlog store from the citation default root ([715f3f97](https://github.com/PseudoSky/adhd/commit/715f3f97))
- **backlog:** narrow citation default external root + single-source missing-path taxonomy ([b86e98d5](https://github.com/PseudoSky/adhd/commit/b86e98d5))
- **backlog:** allow citations under configured external roots (c6d35272) ([69e475ae](https://github.com/PseudoSky/adhd/commit/69e475ae))
- **nx:** reconcile main's e2e lane with the flat ESLint config + fix missing-deps ([cf72a2ab](https://github.com/PseudoSky/adhd/commit/cf72a2ab))
- **backlog:** format PR #23 files; ignore pnpm-lock.yaml in prettier ([#24](https://github.com/PseudoSky/adhd/pull/24), [#23](https://github.com/PseudoSky/adhd/issues/23))
- **nx-build:** run-scoped release manifest token + apigen-cli readiness flake + codegen test output ([#15](https://github.com/PseudoSky/adhd/pull/15))
- **backlog:** self-watchdog + detached group reap so a killed test can't strand funnel consumers ([f3755c3d](https://github.com/PseudoSky/adhd/commit/f3755c3d))
- **backlog:** drop the forbidden 'store-engine' term from the CPU-THRASH-SKIP comment ([4dae6ee2](https://github.com/PseudoSky/adhd/commit/4dae6ee2))
- **vite:** restore import.meta.url in CJS output under vite 8 ([7916e639](https://github.com/PseudoSky/adhd/commit/7916e639))
- **nx:** finish the ESLint v9 flat-config upgrade and unblock the gate ([53f4ff3e](https://github.com/PseudoSky/adhd/commit/53f4ff3e))

### 🔥 Performance

- **backlog:** bake the IR artifact at build; startup never loads ts-morph ([da81f673](https://github.com/PseudoSky/adhd/commit/da81f673))

### ⚠️ Breaking Changes

- **apigen:** regenerate the ADR-0004 golden snapshot, add the MAJOR release note, clear the format gate ([1fea3c2f](https://github.com/PseudoSky/adhd/commit/1fea3c2f))
  McpOutputAdapter.wrapped (exported from
  @adhd/apigen-engine-runtime and @adhd/apigen-plugin-mcp) kept its name but
  inverted its meaning (true now means "the return is already a top-level object,
  emit the value as flat structuredContent", not "wrapped under result"), and an
  MCP tool return that is not a top-level object no longer emits an outputSchema
  or structuredContent. This is semver-MAJOR for those two packages; republish
  them first per ADR-0004 D6.

### ❤️ Thank You

- pseudosky
- Sky

## 1.0.0 (Unreleased)

The first stable release. `@adhd/backlog` is a self-contained backlog system: one store, mounted live to a CLI, an MCP server, and an HTTP surface with zero duplicated logic across hosts. Every operation returns an outcome envelope — `{ok:true, data}` or `{ok:false, error:{code,message,details}}` — so a caller never has to guess whether a call succeeded from a thrown exception.

### 🚀 Features

- **backlog:** the application layer settles on 14 verbs — `get`, `query`, `lookup`, `create`, `update`, `transition`, `claim`, `relate`, `move`, `upsertProject`, `upsertComponent`, `upsertLocation`, `rmLocation`, `delete` — each mounted identically to CLI, MCP, and HTTP.
- **backlog:** `create` takes a flat `{ title, body, project, by }` input plus optional `component`, `kind`, `status`, `priority`, `citations`, `author`, `assignee`, and `duplicateAction` (`'abort' | 'force' | 'comment'`, default `'abort'`); a resolved `project` is required — `create` never mints one.
- **backlog:** `query` accepts a natural-language `text` that routes to semantic or keyword search, and pages results by `limit`/`after` with `hasMore`/`nextCursor`.
- **backlog:** on-write embeddings, with an audit row per write, back semantic search.
- **backlog:** citations are persisted on every item, and repo moves apply their rename plan in two passes so a rename can't cascade mid-write.
- **backlog:** `buildBacklogEnv` now accepts an explicit `namespace` option (`BuildBacklogEnvOptions.namespace`, defaulting to `'production'`), threaded through the CLI (`RunBacklogCliOpts`), `serve` (`RunServeCommandOpts`), and the server library (`StartOpts`) down to `EnvironmentOptions.namespace` — mirroring how `scope` already resolves via an explicit-parameter-first cascade. `backlogEnvironmentSpec.namespaces` declares three values, `['production', 'test', 'sandbox']` (added, `'production'` stays first — every existing caller that omits `namespace` is unaffected). Deliberately no `ADHD_BACKLOG_NAMESPACE` env var: namespace selection is explicit-parameter-only, so it can never be silently overridden by an ambient shell variable.
- **backlog:** a new CLI flag, `--namespace <value>` (SPEC.md §5c), recognized anywhere in argv (like `--help`), selects which declared namespace an invocation resolves under — `production` (default), `test` (a persisted, non-ephemeral store), or `sandbox`. `--namespace sandbox` layers ephemeral-root-minting on top of namespace selection: it mints a fresh throwaway `adhdRoot`, and writes a REAL `config.yaml` there with `embedding.enabled: false` on every invocation, before any config file layer is ever read (D8) — an isolated invocation's embeddings are now off DELIBERATELY, never as an accident of an empty directory (a stray pre-existing `config.yaml` at that path is overwritten, not silently honored). An unrecognized `--namespace` value is rejected before dispatch with the same `invalid_argument` envelope every other CLI failure uses, naming all three valid values and suggesting the nearest match on a near-miss typo. `sandbox-path`'s JSON payload reports `{adhdRoot, namespace, dbPath, embeddingEnabled}`.

### 🩹 Fixes

- **backlog:** the cutover ETL's component mint (`tools/etl/catalog-upsert.ts`'s `upsertComponentTx`) now writes the `owns_project` edge back to its project in the same transaction, matching real `upsertComponent`. Previously a minted component had no incoming `owns_project` edge, leaving it (and every issue under it) unreachable from a project→component→issue two-hop walk — found and root-caused during the cutover tooling's own proving run (SPEC.md §7a): 108 of 145 target components affected, 502 issues unreachable, 0 issues incorrectly written (status/kind/priority/citations/notes all matched).
- **backlog:** the ETL's hand-rolled `upsertProjectTx`/`upsertComponentTx` (`tools/etl/catalog-upsert.ts`) — a duplicate reimplementation of the real registry verbs' find-then-create logic, predating those verbs' existence — are gone. `src/write/catalog.ts`'s `upsertProject`/`upsertComponent` are now split into a transaction-PARTICIPANT core (`upsertProjectTx`/`upsertComponentTx`, taking the caller's own open `tx`) and a thin `executeWriteTransaction`-opening public wrapper, the same shape `claim.ts`/`transition.ts` already use; the ETL's `catalog-upsert.ts` is now a thin adapter that calls the real `*Tx` cores (re-fetching `rowid` via `getNodeByUidTx`, since neither outcome type carries it) instead of hand-rolling the SQL. This closes the exact duplication class that caused the `owns_project`-edge bug above — a future divergence between the two registry verbs and the ETL's own copy is no longer possible, because there is only one copy. Re-proven: an 1788-item re-run against the current corpus into a fresh target reproduces all four parity comparisons clean, including the `owns_project` reachability walk.
- **backlog:** editing an issue's body no longer discards the rest of its graph. The supersede path carried exactly five edges onto the successor — the set the issue CARD reads — so a single body edit silently detached the issue's blockers, dependencies, notes, citations, transitions and entire audit trail. Every remaining edge is now carried forward in both directions, since an issue is the source of some relations and the target of others.
- **backlog:** a burndown no longer inflates after an edit. The open-curve view counted every row alive at a sampled instant, so one logical issue appeared twice after one edit and three times after two; it now resolves each identity chain to its head per instant.
- **backlog:** a ranked or semantic result no longer returns an issue alongside its own stale copy. The relevance path hands its filter to a search backend whose contract cannot express the current-row predicate, so superseded rows stayed rankable — and outranked the live row, since their text is what the query resembled. Those rows are now dropped from the ranked page, with over-fetch so the page stays full.
- **backlog:** the outcome envelope and its error codes now live in one module, mapped by error class rather than by retry bucket.
- **backlog:** id collisions on concurrent `create` are hardened, alongside repo-lookup UX and install/skill packaging.
- **backlog:** superseded ids are rejected on `claim`/`relate`/`move`/`delete` instead of silently operating on a stale record.
- **backlog:** avoid opening the graph store for status-only CLI paths (`--help`, no-args) (DEBT-BACKLOG-CLI-EAGER-STORE-OPEN-001, DEBT-BACKLOG-CLI-STORE-OPEN-001).
- **backlog:** `--namespace sandbox` routes through an explicit `namespace: 'sandbox'` parameter, on top of (never instead of) its throwaway `adhdRoot` swap, closing `BUG-BACKLOG-SANDBOX-SILENT-BYPASS-001`'s bug class structurally — an explicit function parameter cannot be silently overridden by an ambient `ADHD_ROOT` the way a `process.env` read previously could. Also fixes `BUG-BACKLOG-SANDBOX-SERVE-TELEMETRY-001`, found while proving the sandbox flag against `serve`: `runServeCommand`'s own telemetry re-init (BUG-014, re-stamping the process `role:'live-service'` before request handling starts) carried no `logDir` override at all, silently undoing the bin-entry guard's own sandbox-telemetry redirect the moment a long-lived `--namespace sandbox serve` session re-stamped its role — a sandboxed `serve` invocation's telemetry ended up written to the real, HOME-anchored `~/.adhd/sox-ecosystem/backlog/logs` after all. `runServeCommand` now mints its own sandbox log dir the same way `index.ts`'s bin-entry guard does, keyed off `opts.namespace === 'sandbox'`.
- **backlog:** a failed audit write must not fail an already-committed claim.
- **backlog:** a live claim now actually protects an issue. `transition` previously ignored `claimedBy` entirely, so any agent could change an issue's status out from under a claim someone else was actively holding — `claim` was advisory-only. a live claim held by another actor makes `transition` return `validation` with `details.reason: "actor_mismatch"` (plus `heldBy`, `heldSince`), per SPEC-SET S02 AC15; `claim` contention stays `conflict`. A claim that is stale, or held by the same agent, does not block, matching `claim`'s own staleness rule (the shared staleness logic moved into `claim-lease.ts` so both verbs stay in sync).
- **backlog:** `claim` no longer accepts a claim on an already-closed issue. There was nothing to lease on a terminal issue, so this now rejects with a new `IssueTerminalError` (`precondition_failed`) — release/renew are unaffected, since cleaning up a claim on an issue that closed out from under you must still succeed.
- **backlog:** a per-verb `--help` (e.g. `backlog create --help`) now points at `batch action` when it exists as a bulk alternative — real usage testing showed agents doing many one-at-a-time calls in a row without ever discovering the batch primitive, because per-verb help had no cross-reference to it.
- **backlog:** `query --input '{"filter":{"kind":"typo"}}'` (or `status`/`priority`) now rejects with a `BacklogValidationError` naming the unresolved value and suggesting the nearest existing catalog name, instead of silently returning `{total:0, items:[]}` indistinguishable from filtering by a real, sparse (currently zero-issue) value. `kind`/`status`/`priority` are validated against the catalog's own live rows — the real, dynamic value space those open vocabularies have (DATA_MODEL.md §0.2/§2) — never a fixed enum, so a legitimate sparse filter still returns cleanly empty.
- **backlog:** `query`'s `format:'markdown'` is now implemented (`src/query/markdown.ts`) instead of unconditionally rejecting as "not implemented in this slice." Every item-list view (`list`/`ready`/`stale`/`similar`) supports it; `graph`/`order`/`overlap`/`projects`/`components`/`locations` reject it with a clear `InvalidArgumentError` naming why (no item-list shape to render).
- **backlog:** `query --help` and SPEC.md now document that `view:"similar"` requires `filter.anchor` OR `filter.semantic` — previously a caller had to hit the runtime error to discover this.
- **backlog:** `backlog get --help` no longer collapses its mounted `uid`-vs-`registry` union input to the useless `{ input: union }`. The shared apigen `--help`/tool-description generator (`describeParams` in `@adhd/apigen-engine-runtime`) now expands a top-level union's member shapes (`{ uid: string, fields?: ... } | { registry: ..., name: ..., filter?: ... }`) and renders an enum's actual allowed values (`view?: 'list'|'similar'|'projects'|'components'|'locations'|...`) instead of the bare, contentless words `union`/`enum` — this fixes every apigen-mounted CLI/MCP tool's `--help`/description across the monorepo, not just `backlog`.
- **backlog:** `query --help` and `skill/SKILL.md` now surface `view:"projects"`/`"components"`/`"locations"` (the project/component/location registry LIST views) — previously undiscoverable short of reading source, since `view?`'s allowed values rendered as the bare word `enum`.
- **backlog (BUG-BACKLOG-QUERY-REGISTRY-VIEW-STRIPPED-001, root-caused while verifying the above against the real built binary — the prior claim that these three views "already work correctly" was wrong):** `query --input '{"view":"projects"}'` (and `"components"`/`"locations"`) silently stripped every field but `uid` over EVERY transport (CLI/MCP/HTTP) — `{"items":[{"uid":"..."}]}`, with `name`/`path`/`projectUid`/`locType`/`value`/`componentUid` all gone. Root cause was one level up the stack, in `@adhd/apigen-base-logical`'s shared response encoder: `IIssueQueryResult`'s `view`-tagged members declare no `discriminator`, and several branches (`ready`/`stale`/`similar`/`projects`/`components`/`locations`) share identical top-level property names (`view`, `items`), so the encoder's structural tie-break silently re-encoded every one of them through whichever branch was declared earliest (an `items: IIssueCard[]` shape) — correct by coincidence for `ready`/`stale`/`similar` (their items genuinely are `IIssueCard`s) and silently wrong for the three registry views. Fixed at the root in `apigen-base-logical`'s `pickUnionBranch` (an implicit literal-discriminator fallback, before structural scoring) — this fixes every apigen-mounted verb across the monorepo whose response union has this shape, not just `backlog query`.
- **backlog:** the `[inv:singleton]` PID-file writer lock added for `serve` in 0.1.8 (BUG-020) is REMOVED. A deeper read of the currently-pinned `@adhd/sox-store-adapter@0.9.1` found the lock guards a path real `backlog` code cannot reach (the adapter's WAL-checkpoint strategy is hardcoded `'gated'` in production; the adapter's own 1,180-trial internal safety experiment found zero crashes through that gated path) and that the original incident traced to a separate, since-fixed adapter bug (`BUG-STOREADAPTER-COORDINATION-PATH-ASYMMETRY` — a non-canonicalized quiescence check, not a concurrency hazard requiring application-level mutual exclusion). Re-verified empirically: three real two-process sustained-concurrent-write trials via the actual built MCP server, zero failures, exact persisted counts every trial (see STATE.md A17). `backlog serve` now supports any number of concurrent instances against the same store with no coordination between them, matching every other write path in this package (SPEC.md §3/§4's parallel-process-enabled design) — a hard requirement for this rewrite. Durable proof: `src/serve.singleton.spec.ts`.

### 📖 Documentation & tests

- **backlog:** `SPEC.md` describes one surface and nothing else. The data-load section and every reference to it are gone, along with the superseded interface and graph-model documents the package's own source still cited.
- **backlog:** two acceptance criteria were corrected against the shipped design rather than left contradicting it — uniqueness now states the edge-scoped resolve-then-create the write layer performs (it never rejected a duplicate name), and the concurrency gate now names a negative control that is deterministically reachable.
- **backlog:** the audit contract is proven end to end: `actor`, `action` and a **recomputed** `sha` are read off the raw audit node for all six write verbs.
- **backlog:** the banned-terms gate now scans the package's own documents, not just `src/`. Scoping it to source is how a whole stale spec section survived an earlier sweep.

### ❤️ Thank You

- pseudosky

## 0.1.10 (2026-08-20)

### 🩹 Fixes

- **backlog:** don't open the graph store for status-only CLI paths (DEBT-BACKLOG-CLI-STORE-OPEN-001)

- **backlog:** a failed audit write must not fail an already-committed claim

### ❤️ Thank You

- pseudosky

## 0.1.9 (2026-08-20)

### 🩹 Fixes

- **release:** global-CLI currency gate (BUG-027) + assets/build output-scope cache bug (BUG-026)

- **backlog:** converge @adhd/sox-telemetry to a single instance (BUG-BACKLOG-TELEMETRY-001)

- **backlog:** don't open the graph store for --help/version (DEBT-BACKLOG-CLI-EAGER-STORE-OPEN-001)

### ❤️ Thank You

- pseudosky

## 0.1.8 (2026-08-19)

### 🩹 Fixes

- **backlog:** singleton writer lock for `serve` — two concurrent servers against one store corrupted the db (BUG-020). O_EXCL PID-file lock keyed on the canonical realpath'd db path, held from before the store opens until after it is fully closed, so a second `serve` during shutdown drain is refused rather than admitted. Dead holders reclaimed; refusal names the holder pid and lock path.
- **backlog:** consume `@adhd/sox-store-adapter` 0.7.0. The dependency was pinned `^0.5.8`, and a caret on a 0.x pins the MINOR — so it could never resolve past 0.6.0 and none of the WAL/durability work reached this store. Brings the adaptive idle-flush debounce (BL-590), baseline-relative WAL cap (BL-587), and verified busy-error classification in the wal-cap backstop (BUG-019).

### ❤️ Thank You

- pseudosky

## 0.1.7 (2026-08-14)

### 🩹 Fixes

- **backlog:** persist citations, atomic repo moves, signal cleanup

### ❤️ Thank You

- pseudosky

## 0.1.6 (2026-08-12)

### 🩹 Fixes

- **backlog:** honor ADHD_BACKLOG_DATABASE_PATH env override (BUG-002)

### ❤️ Thank You

- pseudosky

## 0.1.5 (2026-08-12)

### 🚀 Features

- **backlog:** swap the raw embedded-database handle for the sox store adapter (F-01)

- **backlog:** F-01 adopt the turso store adapter (resolves blockers)

- **backlog:** convert store to turso store-adapter (F-01+F-02)

### 🩹 Fixes

- **backlog:** dedupe-scan weak FTS match + required-field completeness

- **apigen-cli:** restore 2768 files mass-deleted by 0117eb22 (BUG-APIGEN-052)

- **backlog:** drop the embedded-database dependency — turso-native concurrency fixtures (substrate invariant)

- **backlog:** best-effort store close in finally paths (close error must not mask command outcome)

- **backlog:** init telemetry at CLI composition root (stop silent record drop, role:'cli')

### ❤️ Thank You

- parity-harness-self-test
- pseudosky

## 0.1.3 (2026-07-30)

### 🚀 Features

- **apigen:** generic batch/bulk fan-out operations (FEAT-APIGEN-BULK-OPS-001)

### 🩹 Fixes

- **backlog:** id collision hardening + repo-lookup UX + install/skill packaging

### ❤️ Thank You

- pseudosky

## 0.1.2 (2026-07-27)

### 🚀 Features

- **backlog:** add `backlog install` command — installs the skill AND registers the MCP server into host configs (Claude Code `~/.claude.json` + project `.mcp.json`; opencode `~/.config/opencode/opencode.json` + project) idempotently, at user/project scopes; `install-skill` retained as an alias.

### 🩹 Fixes

- **backlog:** ship `skill/SKILL.md` into `dist/` via a vite `writeBundle` copy plugin (project.json `build.options.assets` is a no-op under `@nx/vite:build`); fix `install-skill` packaged-skill path escaping to `@adhd/skill` in the published rebased layout (BUG-013, BUG-012 class). Harden the inferred `assets` nx target with explicit `outputs` so a `build` cache-hit can't wipe copied assets.

## 0.1.1 (2026-07-27)

### 🩹 Fixes

- **backlog:** fix published tarball crashing at mount — `backlogDistDir()` resolved `client.d.ts` via `import.meta.url + '../dist'`, which escaped to the nonexistent `node_modules/@adhd/dist` once `dist-manifest` rebased the package to its root; now probes for the sibling `client.d.ts` (BUG-012). Adds `server.published-layout.spec.ts` reproducing the published rebased-to-root layout.

### ❤️ Thank You

- pseudosky

## 0.0.3 (2026-07-25)

### 🩹 Fixes

- **apigen,backlog:** killable serve, configurable namespace, flaky test + log spam

- **backlog:** match archived-item exclusion between render and its verify

### ❤️ Thank You

- pseudosky

## 0.0.2 (2026-07-24)

### 🚀 Features

- **backlog:** add CLI entrypoint + bin (live apigen cli-output mount)

- **backlog:** Phase 1/2 apigen import + CI parity gate

- **backlog:** author backlog-usage skill + install-skill CLI

- **backlog:** add `serve` CLI command so .mcp.json has a real entry to spawn

- **backlog:** rootLevel projection filter so new tool items reach root

### 🩹 Fixes

- **backlog:** close out CI Node floor, content-hash collision verification, FTS content immutability, and bounded busy-retry; plus import provenance/silent-drop fixes

- **backlog:** runBacklogCli no longer eagerly opens the store for --help/no-args (DEBT-BACKLOG-CLI-EAGER-STORE-OPEN-001)

- **backlog:** concurrent createItem id-collision + FTS sanitizer gap

- **backlog:** implement real transition/claim audit-log (DEBT-BACKLOG-AUDIT-TRAIL-PARTIAL-001)

- **backlog:** importFromMarkdown upserts on re-import instead of insert-only

- **backlog:** sourcepath-ownership gate for importFromMarkdown (DEBT-BACKLOG-IMPORT-SCOPE-CROSSFILE-001)

- **backlog:** re-import backfills ownership + resurrects superseded ids

### ❤️ Thank You

- pseudosky
