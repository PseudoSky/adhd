/**
 * backlog-grooming.js — recurring, read-only backlog grooming pipeline.
 *
 * Pipeline (as specified):
 *   product reprioritizes + FLAGS each item (debug-triage | architect-spec)
 *     -> parallel lanes: architects | debugger | devops
 *       -> product writes acceptance criteria
 *
 * This workflow is READ-ONLY ON SOURCE. It never edits, generates, or commits
 * code. It never transitions/resolves/merges/splits/deletes a backlog item.
 * The ONLY writes it performs anywhere are:
 *   (a) backlog_update (priority field only), and ONLY inside the two
 *       "product" phases (Triage-and-Flag, Acceptance-Criteria). The current
 *       backlog CLI has no standalone note-append verb (its 14 verbs are
 *       get/query/lookup/create/update/transition/claim/relate/move/
 *       upsert-project/upsert-component/upsert-location/rm-location/delete,
 *       plus batch action) — attaching free text without a status change or a
 *       body-supersede isn't representable, so findings/verdicts/acceptance
 *       criteria are captured in each phase's own structured JSON return
 *       only, never written to the graph as a note;
 *   (b) one markdown artifact at tmp/grooming-<runLabel>.md.
 * Every lane (architect/debugger/devops) is READ-ONLY: it investigates and
 * returns a structured verdict/spec, it does not touch the backlog or the repo.
 *
 * ---------------------------------------------------------------------------
 * WHY THIS SHAPE — the three hard problems this script exists to solve
 * ---------------------------------------------------------------------------
 * (1) PACKET/EXECUTION COMPATIBILITY. Grouping items is easy; grouping them so
 *     a downstream execution workflow (e.g. remediation-pipeline.js) can
 *     actually DISPATCH them is not. Every architect/devops packet carries
 *     concrete `filesTouched` derived from the items' own citations/audit
 *     trail — never a vague subsystem name. After the lanes return, this
 *     script computes a deterministic WAVE PLAN in pure JS (`planWaves`):
 *     packets sharing a file never share a wave, and any packet touching a
 *     root-sensitive file (package.json/project.json/nx.json/pnpm-lock.yaml/
 *     .gitignore at repo root) is forced into its own solo wave, because nx
 *     treats a root-config change as affecting the entire workspace graph.
 *     This is NOT theoretical here: an unscoped full-graph run has already
 *     cost three package publishes in this repo, and concurrent writers in
 *     one tree produce real gate flakes (DEBT-BUILD-001).
 *
 * (2) RE-DISPATCH CRITERIA. The final phase computes an explicit machine
 *     readable verdict — `shouldRegroom`, `reason`, `suggestedIntervalHint` —
 *     from five concrete, checkable signals (drift / decay-rate / untriaged
 *     high-priority / incomplete packets / growing escalations). See the
 *     `computeRegroomVerdict` function for the thresholds and the header
 *     comment above it for the rationale. Biased toward NOT re-running.
 *
 * (3) GENUINELY DIFFERENT LANES. debugger verifies-or-kills a premise and is
 *     explicitly allowed to conclude DEAD; architect/devops spec a REAL,
 *     under-specified item (devops additionally calls out release/gate
 *     implications). Any lane may HAND BACK an item it believes was
 *     mis-routed; handbacks get a small, bounded correction dispatch to the
 *     lane the handback suggests, rather than forcing wrong-shaped work.
 *
 * ---------------------------------------------------------------------------
 * args (all optional; sane defaults for an unscoped full run)
 * ---------------------------------------------------------------------------
 *   priorities            string[]  scope AFTER inventory to these priorities
 *                                   (CRITICAL|HIGH|MEDIUM|LOW). default: all.
 *   kinds                 string[]  scope AFTER inventory to these kinds.
 *                                   default: all.
 *   dryRun                boolean   default false. When true, the product
 *                                   phases compute what they WOULD write but
 *                                   make no backlog_update (priority) calls.
 *   repoRoot              string    optional absolute checkout path. Only prefixes
 *                                   the artifact path; default is repo-relative.
 *   runLabel              string    default 'latest'. Artifact path becomes
 *                                   tmp/grooming-<runLabel>.md. Fixed/stable —
 *                                   this script cannot call Date.now().
 *   previousOpenCount     number    optional. Total open-item count (adhd +
 *                                   PseudoSky/adhd) recorded by the LAST run's
 *                                   artifact. Feeds the drift signal. Read it
 *                                   off the previous tmp/grooming-*.md and
 *                                   pass it back in on the next invocation.
 *   previousUnresolvedCount number  optional. Unresolved-escalation count
 *                                   from the last run's artifact. Feeds the
 *                                   escalation-growth signal.
 *
 * Returns: { totalOpen, specPackets, debugVerdicts, wavePlan, regroom,
 *            artifactPath }
 */

export const meta = {
  name: 'backlog-grooming',
  description: 'Recurring, read-only backlog grooming: product flags each item for debug-triage or architect-spec, three parallel lanes (architect/debugger/devops) investigate, product writes acceptance criteria and a wave-planned markdown report with an explicit re-dispatch verdict.',
  whenToUse: 'Run periodically (see the artifact\'s suggestedIntervalHint) or when the caller already knows the open-item count has moved materially. Never implements or commits — output is a plan for a separate execution workflow.',
  phases: [
    { title: 'Inventory', detail: 'preflight-gated graph access (mcp or CLI, abort if neither), then a partition-by-kind pull of every open item in adhd + PseudoSky/adhd, reconciled against backlog_query meta.total' },
    { title: 'Triage & Flag', detail: 'product (WRITE: priority only, via backlog_update): reprioritize, flag debug-triage vs architect-spec, route to a lane; findings recorded in the structured return, not as a graph note' },
    { title: 'Lanes', detail: 'parallel, READ-ONLY: items are CONSOLIDATED by overlapping file reservations before architect/devops/debugger see them (one architect owns each file); may hand back mis-routed items' },
    { title: 'Reroute', detail: 'READ-ONLY: bounded correction dispatch for any items a lane handed back, sent to the lane it actually belongs in' },
    { title: 'Acceptance Criteria', detail: 'product (WRITE: priority only, via backlog_update): finalizes consumer-visible acceptance criteria / verify-or-dead findings in the structured return, read-back confirmed on the priority field only' },
    { title: 'Report', detail: 'writes exactly one markdown artifact: wave plan, lane summaries, and the machine-readable regroom verdict' },
  ],
}

// ============================================================================
// args
// ============================================================================
const RAW_ARGS = (typeof args !== 'undefined' && args) || {}
let A = RAW_ARGS
if (typeof RAW_ARGS === 'string') {
  try {
    A = JSON.parse(RAW_ARGS)
  } catch (e) {
    throw new Error('backlog-grooming: args arrived as a string and is not valid JSON: ' + e.message)
  }
}
if (typeof A !== 'object' || A === null || Array.isArray(A)) {
  throw new Error('backlog-grooming: args must be an object (or a JSON string encoding one), got ' + (Array.isArray(A) ? 'array' : typeof A))
}

// Optional absolute prefix for the artifact path. Unset (the default) keeps the
// artifact path repo-relative (`tmp/grooming-<runLabel>.md`), resolved against the
// agents' cwd — i.e. the checkout the workflow was launched from, on any machine.
if (A.repoRoot != null && (typeof A.repoRoot !== 'string' || !A.repoRoot.startsWith('/'))) {
  throw new Error('backlog-grooming: args.repoRoot must be an absolute checkout path')
}
const REPO_ROOT = A.repoRoot?.replace(/\/+$/, '') ?? ''
const REPOS = ['adhd', 'PseudoSky/adhd'] // sox-ecosystem is a DIFFERENT repository — always out of scope here
const SCOPE_PRIORITIES = A.priorities && A.priorities.length ? A.priorities : null
const SCOPE_KINDS = A.kinds && A.kinds.length ? A.kinds : null
// Test/smoke scoping. `onlyIds` pins the run to an explicit uid allowlist and
// `maxItems` truncates after scoping — both exist so the full pipeline (preflight ->
// inventory -> triage -> lanes -> persistence audit) can be exercised end to end on
// one real item without a 500-agent fan-out.
const ONLY_IDS = Array.isArray(A.onlyIds) && A.onlyIds.length ? new Set(A.onlyIds) : null
const MAX_ITEMS = Number.isInteger(A.maxItems) && A.maxItems > 0 ? A.maxItems : null
const DRY_RUN = !!A.dryRun
const RUN_LABEL = A.runLabel || 'latest'
const ARTIFACT_PATH = `${REPO_ROOT ? REPO_ROOT + '/' : ''}tmp/grooming-${RUN_LABEL}.md`
const PREV_OPEN_COUNT = typeof A.previousOpenCount === 'number' ? A.previousOpenCount : null
const PREV_UNRESOLVED_COUNT = typeof A.previousUnresolvedCount === 'number' ? A.previousUnresolvedCount : null

// ============================================================================
// small pure-JS helpers (no fs/Date/Math.random — none needed)
// ============================================================================
function groupBy(arr, keyFn) {
  const m = new Map()
  for (const item of arr) {
    const k = keyFn(item)
    if (!m.has(k)) m.set(k, [])
    m.get(k).push(item)
  }
  return m
}

function chunkArray(arr, size) {
  const out = []
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size))
  return out
}

// Identity is the single global `uid` every backlog verb returns — there is no
// family-scoped human-readable id to derive a prefix from any more. Clustering
// affinity below uses `kind` instead: it is in the cheap default `get`/`query`
// card (`uid, title, kind, status, priority`), so grouping by it costs nothing
// extra to populate, and it is a real, still-existing field on every item.

// ---------------------------------------------------------------------------
// FILE RESERVATIONS — derived deterministically from data the item already
// carries (citations[].file, plus path-shaped tokens in title/body). This is the
// input to consolidation: we group by what work would TOUCH, not by what it is
// NAMED. 184 of 258 open items (71%) yield at least one path-qualified file.
// ---------------------------------------------------------------------------
// Extension alternation order matters: longer alternatives MUST precede their own
// prefixes or `package.json` matches as `package.js` and silently becomes a
// different reservation. (This bit the analysis that produced these numbers.)
const FILE_EXT = 'tsx|ts|mjs|cjs|jsonc|json|js|md|py|rs|yaml|yml|toml|sh'
const FILE_ROOTS = 'packages|entrypoint|tools|scripts|docs|apps|libs|\\.claude|\\.adhd'
const PATH_RE = new RegExp('((?:' + FILE_ROOTS + ')\\/[A-Za-z0-9._\\-\\/]+\\.(?:' + FILE_EXT + '))', 'g')

// Only PATH-QUALIFIED files are reservations. A bare `AGENTS.md` is referenced by
// 50 items; treating it as a shared reservation collapses half the backlog into one
// packet. Root-sensitive bare names are handled separately by planWaves(), which
// already forces them solo.
function reservationsOf(item) {
  const out = new Set()
  for (const c of item.citations || []) {
    const f = c && typeof c === 'object' ? String(c.file || '').trim() : ''
    if (f.includes('/')) out.add(f)
  }
  const text = `${item.body || ''} ${item.title || ''}`
  let m
  PATH_RE.lastIndex = 0
  while ((m = PATH_RE.exec(text)) !== null) out.add(m[1])
  return out
}

// Pack items into clusters that actually REACH `max`, using `keyOf` only as an
// affinity/sort key. The previous code emitted one cluster per distinct key and
// then chunked it, so a corpus of near-unique keys produced near-singleton
// clusters and `max` was never reached: 354 items -> 233 groups, 197 singletons,
// i.e. ~10x the agent calls the constants imply. chunkArray only ever SPLITS;
// nothing ever PACKED. (DEBT-WORKFLOW-GROOMING-CLUSTER-FRAGMENTATION-001)
function packByAffinity(items, max, keyOf) {
  const sorted = [...items].sort((a, b) => {
    const ka = keyOf(a); const kb = keyOf(b)
    if (ka !== kb) return ka < kb ? -1 : 1
    return String(a.uid) < String(b.uid) ? -1 : 1
  })
  const out = []
  for (let i = 0; i < sorted.length; i += max) out.push(sorted.slice(i, i + max))
  return out
}

// CONSOLIDATION — group items by OVERLAPPING FILE RESERVATIONS before the
// architect lane, so one architect sees every item that would touch the same file
// and can write one coherent spec instead of N conflicting ones.
//
// Deliberately NOT connected-components/union-find: transitive closure over shared
// files chains everything through hub files and produced a single 121-item blob
// against 117 singletons on the real corpus. Greedy seed-and-grow with a hard cap
// keeps packets cohesive AND bounded (measured: 177 items -> 81 packets, max 8).
//
// Fully deterministic — seeds by (reservation count, uid) and breaks overlap
// ties by uid. No Date.now()/Math.random() (both unavailable in workflow
// scripts, and either would break resume-by-cache-key).
function consolidateByReservations(items, max) {
  const files = new Map()          // file -> [item...]
  const reserved = new Map()       // uid -> Set(files)
  const unreserved = []
  // Identity is the single global `uid` every backlog verb returns -- it is
  // unique across the ENTIRE graph, not scoped per repo/project, so no composite
  // key is needed here. (An earlier human-readable id scheme was NOT globally
  // unique and required keying on (repo, id) to avoid cross-repo collisions;
  // that hazard does not exist under uid identity.)
  const uid = (it) => it.uid
  for (const it of items) {
    const f = reservationsOf(it)
    if (!f.size) { unreserved.push(it); continue }
    reserved.set(uid(it), f)
    for (const path of f) {
      if (!files.has(path)) files.set(path, [])
      files.get(path).push(it)
    }
  }

  // FILE-GROUP-FIRST assignment. The earlier greedy seeded on "most reservations" and
  // grew by overlap, which let a packet fill to `max` before it had absorbed every
  // sharer of a file it already owned. Measured result: 36 files were split across
  // packets and NONE of them were cap-forced — entrypoint/backlog/src/cli.ts had 7
  // sharers (under the cap of 8) spread over 4 packets. That is exactly the collision
  // consolidation exists to prevent, so the grouping is now driven by the file groups
  // themselves rather than by item adjacency.
  //
  // Invariant: for any file with <= max sharers, all of its items land in ONE packet.
  // A file with more sharers than the cap is chunked, and that is the only legitimate
  // split — it is reported by splitFileGroups so the caller can raise the cap knowingly.
  const placed = new Set()
  const packets = []
  const order = [...files.entries()].sort((a, b) => (b[1].length - a[1].length) || (a[0] < b[0] ? -1 : 1))
  let splitFileGroups = 0
  for (const [path, group] of order) {
    const pending = group.filter((it) => !placed.has(uid(it)))
    if (!pending.length) continue
    if (pending.length > max) splitFileGroups++
    for (let k = 0; k < pending.length; k += max) {
      const chunk = pending.slice(k, k + max)
      // Prefer an existing packet that already owns this file AND has room, so a group
      // split by the cap stays as contiguous as possible.
      // Pick the packet with the MOST file overlap with this chunk, not merely one that
      // already owns `path`. An item cites several files, so the chunk drags its whole
      // reservation set along; homing it on maximum overlap is what actually collapses
      // duplicate file-opens across agents.
      let host = null
      let hostOverlap = 0
      const chunkFiles = new Set()
      for (const it of chunk) for (const f of reserved.get(uid(it)) || []) chunkFiles.add(f)
      for (const pk of packets) {
        if (pk.items.length + chunk.length > max) continue
        let ov = 0
        for (const f of pk.files) if (chunkFiles.has(f)) ov++
        if (ov > hostOverlap) { hostOverlap = ov; host = pk }
      }
      if (host) {
        host.items.push(...chunk)
        for (const f of chunkFiles) if (!host.files.includes(f)) host.files.push(f)
      } else {
        packets.push({ items: [...chunk], files: [...chunkFiles], reason: 'file-overlap' })
      }
      for (const it of chunk) placed.add(uid(it))
    }
  }
  // Record every file each packet actually touches (an item carries more than the one
  // file that placed it), so the lane is told the full surface it owns.
  for (const pk of packets) {
    const all = new Set(pk.files)
    for (const it of pk.items) for (const f of reserved.get(uid(it)) || []) all.add(f)
    pk.files = [...all].sort()
  }

  // Items with no extractable reservation cannot be consolidated on file evidence.
  // They are packed by (repo, kind) affinity and flagged so the lane knows the
  // packet is a bag of neighbours, not a genuine shared-file unit.
  for (const chunk of packByAffinity(unreserved, max, (it) => `${it.repo}|${it.kind}`)) {
    packets.push({ items: chunk, files: [], reason: 'no-reservations' })
  }
  if (splitFileGroups) {
    log(`consolidation: ${splitFileGroups} file group(s) exceeded the packet cap of ${max} and were chunked — those files have more than one owning agent.`)
  }
  return backfillPackets(packets, max)
}

// Bin-pack under-full packets together so we stop paying a whole agent's fixed
// overhead (preamble + tool gate + fetch round-trip, ~8.5k tokens observed) for a
// packet of one.
//
// Measured on the debugger-eligible corpus: consolidating 166 items purely by file
// overlap produced 71 packets against the then-affinity-packing's 21 (that measurement
// predates the switch from family-affinity to (repo, kind)-affinity below; the packet
// counts are historical, the argument for backfilling is not), while saving only 15% of
// redundant file opens — i.e. the "better" grouping was ~3x more expensive overall,
// because non-overlapping items each became a singleton. Backfilling recovers the
// agent count without breaking any file group.
//
// Backfill only ever MERGES whole packets, never splits one, so it cannot make file
// co-location worse. A merged packet just carries two independent file groups, and the
// lane emits separate output per group.
//
// There is NO "one owner per file" guarantee, and this is not a defect to fix — it is
// structural. An item citing both db.ts and cli.ts can only live in one packet, so
// whichever of those two file groups is placed second loses that member. Guaranteeing
// one owner per file means merging every transitively-connected item, which on this
// corpus is a single 121-item component — far past any workable packet cap. Measured
// on the live backlog at max=8: 47 of ~450 files in the debugger lane and 121 of ~700
// in the architect lane are touched by more than one packet, essentially all of them
// spread over just 2 packets. Agents must therefore treat a reserved file as SHARED,
// not owned, which is why the lane prompts require findings to be persisted per item
// via the backlog tool rather than as a whole-file rewrite.
function backfillPackets(packets, max) {
  const full = packets.filter((p) => p.items.length >= max)
  const partial = packets.filter((p) => p.items.length < max)
    .sort((a, b) => (b.items.length - a.items.length) || (String(a.items[0].uid) < String(b.items[0].uid) ? -1 : 1))
  const merged = []
  for (const p of partial) {
    const host = merged.find((m) => m.items.length + p.items.length <= max)
    if (!host) { merged.push({ items: [...p.items], files: [...p.files], reason: p.reason, groups: [p.files] }); continue }
    host.items.push(...p.items)
    for (const f of p.files) if (!host.files.includes(f)) host.files.push(f)
    host.groups = [...(host.groups || [host.files]), p.files]
    host.reason = host.reason === p.reason ? host.reason : 'mixed-groups'
  }
  return [...full, ...merged]
}

const ROOT_SENSITIVE_FILES = new Set(['package.json', 'project.json', 'nx.json', 'pnpm-lock.yaml', '.gitignore'])
const isRootSensitive = (f) => typeof f === 'string' && !f.includes('/') && ROOT_SENSITIVE_FILES.has(f)

// Deterministic collision-aware wave planner (requirement 1).
// - any packet touching a root-sensitive file, or self-flagged soloRequired, gets its OWN wave
// - remaining packets are greedily placed into the first wave with zero filesTouched overlap
function planWaves(packets) {
  const solo = []
  const normal = []
  for (const p of packets) {
    const touchesRoot = (p.filesTouched || []).some(isRootSensitive)
    if (touchesRoot || p.soloRequired) solo.push({ ...p, soloRequired: true, soloReason: touchesRoot ? 'touches root-sensitive file' : (p.soloReason || 'lane-flagged solo') })
    else normal.push(p)
  }
  const waves = []
  for (const p of normal) {
    const pFiles = new Set(p.filesTouched || [])
    let placed = false
    for (const wave of waves) {
      const collides = wave.some((q) => (q.filesTouched || []).some((f) => pFiles.has(f)))
      if (!collides) {
        wave.push(p)
        placed = true
        break
      }
    }
    if (!placed) waves.push([p])
  }
  for (const p of solo) waves.push([p])
  return waves
}

// A status is CLOSED only if it positively asserts the work is done or void.
// Anything else — including UNKNOWN/MIXED/PARTIAL — is still open work.
const CLOSED_STATUSES = new Set(['RESOLVED', 'FIXED', 'VERIFIED', 'SUPERSEDED', 'SHIPPED', 'INVALID', 'DUPLICATE', 'ARCHIVED'])

// ---------------------------------------------------------------------------
// ACCOUNTABILITY ENFORCEMENT — a self-report is only worth something if the
// orchestrator acts on it. These run over every agent result.
// ---------------------------------------------------------------------------

// Drop results from agents that admitted they had no graph access, and surface the
// count. Such a result is not partial data — it is fabrication risk, and merging it
// silently is exactly how 22 nonexistent ids entered the last run's output.
function rejectBlindResults(results, label) {
  const kept = []
  const blind = []
  for (const r of results) {
    if (!r) continue
    if (r.toolAccess === 'none' || !r.toolAccess) blind.push(r)
    else kept.push(r)
  }
  if (blind.length) {
    log(`REJECTED ${blind.length}/${results.filter(Boolean).length} ${label} result(s): agent reported no graph access.`)
    for (const b of blind.slice(0, 5)) log(`   [${b.clusterLabel}] ${String(b.toolAccessDetail || '').slice(0, 180)}`)
  }
  return { kept, blindCount: blind.length }
}

// Fabrication tripwire: ids the agents could not resolve. Reported, never silently
// dropped — a rising count means the corpus and the graph have diverged.
function collectUnresolved(results) {
  const out = []
  for (const r of results) for (const u of (r && r.unresolvedIds) || []) out.push(u)
  return out
}

// Persistence audit. `persistence` is the agent's own receipt; readBackConfirmed is
// the only field that reflects an observation rather than an intention, so it is the
// one we count.
function auditPersistence(results, label) {
  let claimed = 0; let confirmed = 0; const failures = []
  for (const r of results) {
    for (const pr of (r && r.persistence) || []) {
      if (pr.noteAppended) claimed++
      if (pr.readBackConfirmed) confirmed++
      else failures.push(`${pr.repo || '?'}::${pr.uid} ${pr.error ? '- ' + pr.error : ''}`)
    }
  }
  log(`persistence [${label}]: ${confirmed} confirmed / ${claimed} claimed` +
    (failures.length ? ` — ${failures.length} unconfirmed` : ''))
  for (const f of failures.slice(0, 5)) log(`   UNCONFIRMED ${f}`)
  return { claimed, confirmed, failures }
}

function passesScope(item) {
  // Status is enforced HERE, in JS, not left to the inventory agent's prompt.
  // Run wf_28c6a91a-4c9 inventoried 354 items when only 258 were open: ~1/3 of the
  // entire run's spend went to items that were already RESOLVED/FIXED/SUPERSEDED.
  // The prompt already said "status open"; the agent could not honour it because the
  // backlog tools were absent (see TOOL PREFLIGHT). A prompt is not a filter.
  //
  // Exclude CLOSED statuses rather than requiring status==='OPEN'. The graph's own
  // definition of open is broader: backlog_query's meta.total for PseudoSky/adhd
  // reports open=258 = OPEN(216) + UNKNOWN(23) + MIXED(17) + PARTIAL(1) + DEFERRED(1).
  // Requiring 'OPEN' would silently drop those 42 — the exact class of item most
  // in need of grooming, since UNKNOWN/MIXED/PARTIAL means nobody could tell.
  if (CLOSED_STATUSES.has(String(item.status || 'OPEN').toUpperCase())) return false
  if (SCOPE_PRIORITIES && !SCOPE_PRIORITIES.includes(item.priority)) return false
  if (SCOPE_KINDS && !SCOPE_KINDS.includes(item.kind)) return false
  if (ONLY_IDS && !ONLY_IDS.has(item.uid)) return false
  return true
}

// ---------------------------------------------------------------------------
// LANE ELIGIBILITY — markers already carried by every item, used to disqualify
// work before it is dispatched rather than paying an agent to discover it.
// ---------------------------------------------------------------------------

// The debugger lane asks "is this item's premise STILL TRUE?". That question only
// has meaning for a claim about current behaviour. A FEAT/TASK/CHORE/AMA is a want,
// not a claim — there is nothing to have decayed. Measured on the 2026-08-19 corpus
// this disqualifies 79 of 258 open items (FEAT 62, AMA 9, TASK 5, CHORE 2, OBS 1).
// Every lane that READS items from the graph or WRITES findings back must run on an
// agentType that carries BOTH transports: the `mcp__backlog__*` tools AND `Bash` (for
// the `backlog` CLI fallback). This is not a style preference — it is the direct fix
// for the failure that wasted the 19M-token run.
//
// Those lanes were on `product-manager`, whose tool grant is
//   Read, Write, Edit, Glob, Grep, WebFetch, WebSearch, ..., mcp__backlog__*
// with NO Bash. So when the agent-mcp server was down, the lane had no second way to
// reach the graph: 82% of triage agents answered from the item data inlined in their
// own prompt, inventing 22 item IDs that do not exist and mis-tagging ~7% of repos.
// The TOOL_GATE added since then converts that silent fabrication into a loud
// `toolAccess:"none"` — which is strictly better, but it means a product-manager lane
// now ABORTS the whole run instead of fabricating. Either way the lane cannot work.
//
// `general-purpose` grants `*`, so both transports are guaranteed present. The lane's
// role is carried by its prompt (BACKLOG_MECHANICS + TOOL_GATE + the task text), not by
// the agent persona, so nothing is lost by moving off `product-manager`.
//
// If you change this, the lane must still satisfy: has Bash AND has mcp__backlog__*.
const GRAPH_AGENT = 'general-purpose'

const DEBUGGABLE_KINDS = new Set(['BUG', 'DEBT', 'INVESTIGATION', 'ENV', 'MIG', 'TEST'])
function needsDebugger(item) {
  return DEBUGGABLE_KINDS.has(String(item.kind || '').toUpperCase())
}

// The architect lane writes a spec for items that are REAL but UNDER-SPECIFIED.
// An item already attached to a plan is, by definition, already specified — the
// plan IS its spec. 24 of 258 open items carry a `plan`.
function needsArchitect(item) {
  return !item.plan
}

// ============================================================================
// shared prompt preamble — embedded in EVERY agent() prompt (prompts are
// self-contained; agents have none of this context unless it is inlined)
// ============================================================================
const TOOL_GATE = `
STEP 0 — TOOL SELF-CHECK. DO THIS BEFORE ANYTHING ELSE. NON-NEGOTIABLE.
Inspect your OWN available tools and confirm you can reach the backlog graph:
  (a) an mcp__backlog__* tool (e.g. backlog_get), OR
  (b) a Bash tool, through which the global \`adhd-backlog\` CLI is reachable.
Then PROVE it with one real call (backlog_get on one of your assigned uids, or
\`adhd-backlog backlog get --input '{"uid":"<UID>"}'\`).

If NEITHER path works, STOP IMMEDIATELY. Do not analyse. Do not infer. Do not answer
from anything written in this prompt. Return at once with:
    toolAccess = "none"
    toolAccessDetail = <the exact tools you could see, and what your probe returned>
and EMPTY result arrays. A run that aborts loudly is worth more than a run that
looks complete.

WHY THIS RULE EXISTS — this is not hypothetical. Run wf_28c6a91a-4c9 spent 19.3M
tokens and 191 of its 234 triage agents had no backlog tool at all. Instead of
stopping, they answered from data inlined in their prompt. They produced 22 backlog
ids that DO NOT EXIST — not random noise, but plausible pattern-completions:
FEAT-APIGEN-SERVE-CORE-001 (the family has -000 and -005..-009, never -001), NB-003
(the real item is NB-3), RISK-001 (the real item is RISK-SERVE-CORE-PLAN-001). They
also mis-tagged the repo on 7% of items. Every one of those outputs looked correct.
Confident fabrication is the failure mode this gate exists to prevent.

You MUST report toolAccess ("mcp" | "cli" | "none") and toolAccessDetail in your
result. It is a required field. Answering "mcp" without having made a successful
call is a false report.
`.trim()

const BACKLOG_MECHANICS = `
${TOOL_GATE}

BACKLOG MECHANICS — this is a live, defect-prone system, follow this exactly:
- The graph (mcp__backlog__* tools / the \`adhd-backlog\` CLI's \`backlog <verb> --input '<json>'\` convention) is the ONLY source of truth. Any BACKLOG.md still on disk is a dead artifact — nothing regenerates it and nothing reads it — so NEVER read it, NEVER edit it, and NEVER cite it as evidence.
- Identity is the single global \`uid\` every verb returns (from \`create\`, \`query\`, \`get\`, etc.) — it is unique across the ENTIRE graph, not scoped per repo/project. There is no human-readable id to guess or reconstruct; if you don't have an item's uid, you don't have the item.
- THE REPO KEY IS FORKED. Items live under repo="adhd" (~31 open) or repo="PseudoSky/adhd" (~208 open). "sox-ecosystem" is a DIFFERENT repository and is ALWAYS out of scope for this run — never call it. Pass repo explicitly on every single call; never assume a default.
- Use \`backlog_query\`/\`adhd-backlog backlog query --input\` for search and paging; trust \`meta.total\`/\`meta.returned\`/\`meta.truncated\` on every page rather than assuming a page is complete because no error was thrown — do not paginate past what \`meta.truncated\` tells you is there.
- Every write (backlog_update for a priority change) MUST be READ BACK with backlog_get afterward. A success response from the write call is NOT proof it landed — an item here sat OPEN for a full day because a resolution was written as a note and the status field itself never transitioned. Confirm the field you changed actually changed.
- THERE IS NO STANDALONE "APPEND A NOTE" VERB. The current backlog surface has exactly 14 verbs (\`get\`, \`query\`, \`lookup\`, \`create\`, \`update\`, \`transition\`, \`claim\`, \`relate\`, \`move\`, \`upsert-project\`, \`upsert-component\`, \`upsert-location\`, \`rm-location\`, \`delete\`) plus \`batch action\` — none of them attach a free-text note to an item without also changing its status (\`transition\`'s optional \`note\`) or its body (\`update\`'s \`body\`, which MINTS A NEW uid and supersedes the item — never do this for a routine finding). This workflow does NOT write findings to the graph as notes any more: record every finding, verdict, and rationale in your OWN structured JSON return only. Set \`noteAppended=false\` and \`readBackConfirmed=false\` on every such entry — that is the honest, correct value now, not a failure.

DECAYED-PREMISE LENS — apply this skeptically to every item, always:
A large fraction of this backlog was accurate when filed and is FALSE now. Confirmed recent examples: a patch claimed applied that was never applied; a file reported "missing" that existed in another worktree; a directory that had since moved; a gitignore rule added later that already covers the complaint; the single CRITICAL on a triage list where 3 of its 6 claims were already fixed on main; a HIGH item that was a false alarm caused by a diagnostic script that MUTATED the artifact it was inspecting. Default posture: verify against CURRENT code, not against the item's own text. An item's age or prior priority is not evidence of its current truth.

CITATION DISCIPLINE — no citation, no claim:
Every factual claim you make in your structured output must resolve to a file:line you personally opened, or a command whose real output you personally saw. A grep hit is not "reading" — open the file. If you did not verify something, say "unverified" — do not imply it.

READ-ONLY-ON-SOURCE — this entire workflow only grooms, specs, and plans:
You MUST NOT edit, create, or delete any repository file. You MUST NOT run \`git commit\`, \`git add\`, \`git push\`, or any mutating git command. You MUST NOT run \`git stash\`, \`git reset --hard\`, \`git checkout -- .\`/whole-tree restore, or \`git clean -f\`. Read-only investigation only: \`git log\`, \`git diff\`, \`git show\`, \`grep\`, reading files, \`npx nx graph\`, and — ONLY where genuinely needed to reproduce a bug for the debugger lane — a read-only \`npx nx build/test\` run is fine (build output is gitignored). Never \`--skip-nx-cache\`, never invoke \`tsc\` directly.
`.trim()

const PREFLIGHT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['ok', 'path', 'detail'],
  properties: {
    ok: { type: 'boolean' },
    path: { type: 'string', enum: ['mcp', 'cli', 'none'] },
    detail: { type: 'string' },
  },
}

// The CLI's real calling convention: the bin is \`adhd-backlog\` (NOT \`backlog\` — that
// bare name collides with an unrelated public npm package), and EVERY verb takes a
// single \`--input '<json>'\` flag carrying one JSON object — there are no per-field
// flags and no kebab-case flag names. Stating this here saves every agent from
// rediscovering it, and from concluding the CLI is unusable when it is not.
const CLI_CRIBSHEET = `
\`adhd-backlog\` CLI (global, on PATH) — the authoritative fallback when mcp__backlog__* is absent. Every verb takes ONE \`--input '<json>'\` flag, no per-field flags:
  adhd-backlog backlog query  --input '{"filter":{"repo":"<repo>","status":"open"},"limit":50}'
  adhd-backlog backlog get    --input '{"uid":"<UID>"}'
  adhd-backlog backlog get    --input '{"uid":"<UID>","fields":["body","citations","auditTrail","notes","blockers"]}'
  adhd-backlog backlog update --input '{"uid":"<UID>","by":"<who>","priority":"<ENUM>"}'
Gotchas that WILL bite you:
- \`query\`'s \`filter\` is an object, not a flat set of flags — e.g. \`{"repo":"<repo>","status":"open"}\`.
- \`get\`'s default return is a terse five-field card (uid/kind/title/status/priority) — ask for \`body\`/\`citations\`/\`notes\`/\`auditTrail\`/\`blockers\` explicitly via \`fields\` when you need them; each opt-in field costs a genuine extra read.
- Output is JSON on stdout mixed with pino log lines on stderr — parse stdout only.
- Every response is the envelope \`{ok, data, warnings, meta}\` or \`{ok:false, error:{code, message, details}}\` — never assume an unwrapped payload.
- The repo key is FORKED: items live under "adhd" OR "PseudoSky/adhd". Never guess
  which; if a write reports "did you mean repo X?", the item is in X.
`.trim()

const TOOL_PREFLIGHT_PROMPT = `Determine whether this session can actually reach the backlog graph. Do not groom anything; this is a capability check only.

1. Look at your OWN available tools. Is any mcp__backlog__* tool present (e.g. backlog_query)?
   - If yes, CALL backlog_query with a small limit (e.g. \`{"filter":{"status…96967 tokens truncated…1 (readonly arrays) — nested-type extraction dropping the logical format.
- **Impact:** correct round-trip (envelope preserves the value) but non-idiomatic wire; cross-host byte-equality for nested rich fields not guaranteed.
- **Fix:** propagate logical `format` into inline object-type field schemas in `ts-json-schema.ts`; add a nested-Date-in-object extraction + round-trip test.

#### BUG-APIGEN-013 — RESOLVED

Logical types (Date/bigint/Decimal/bytes/uuid) now extract their `format` at ANY nesting depth and import form (built-ins via a ts-json-schema-generator custom parser augmentor; imported externals like `Decimal` via qualified-import + alias rewrite). Verified live: `Promise<{ at: Date }>` → `{"at":"…RFC3339…"}`, `{ cost: Decimal }` (default+alias import) → `{"cost":"123.456"}`, `Decimal[]` nested → plain strings — no `$apigen` envelope. apigen-core 191 tests green.

#### DEBT-APIGEN-LINT-002 — broader workspace lint debt (surfaced fixing LINT-001) — RESOLVED 2026-06-26

- **RESOLVED + orchestrator-VERIFIED (2026-06-26).** Full `nx run-many -t lint` over all 21 apigen projects → **EXIT=0, 0 errors**; `nx run-many -t test` (19 projects) → **EXIT=0**. Breakdown:
  - **Stub `src/index.ts`** for the 5 unscaffolded packages confirmed present (resolves the autofix ENOENT). _Still true:_ replace stubs with real exports when the agent-\* plans execute (stubs are comment-marked) — tracked, not blocking.
  - **`vite.config.ts` boundary violation — fixed repo-wide:** every affected apigen project's `.eslintrc.json` now carries the same `ignorePatterns: [..., "vite.config.{js,ts,mjs,mts}"]` template as api-fastify (14 configs). No rule weakened.
  - **Pre-existing `nx lint` errors fixed by real code changes** (not suppressed): missing `package.json` deps added with correct version specifiers (`@adhd/apigen-errors`/`-logical` across runtime/core/cli/cli-output/mcp); `no-nested-ternary`, `no-useless-escape`, `no-loss-of-precision` (→ `Number('…')`, value-preserving, test negative-controls only), `prefer-const`, `require-yield`, `no-extra-semi`, `no-empty-interface`, `no-inner-declarations` each refactored surgically; the only `eslint-disable` additions are 4 legit lazy `require()` sites in `ts-json-schema.ts`.
- **Residual (non-gating):** warnings remain across several projects (`0 errors, N warnings`) — pre-existing, not part of this debt; a separate optional warning-cleanup pass if desired. The 3 stale "gated behind…" comments in `run_tests.py` (BUG-014) were cleaned up (RESOLVED 2026-07-04).

#### BUG-DISPATCH-003 — `dispatch-client` re-exports optimizer surface (layering leak)

- **Where:** `packages/dispatch/dispatch-client/src/index.ts`
- **Symptom:** re-exports `snapshot`/`optimize` from `@adhd/dispatch-optimizer`, letting consumers import optimizer surface through the client layer.
- **Status:** INVALID 2026-07-02 — not present in current source. `index.ts` exports only client/serializer symbols and has never re-exported optimizer surface on this branch (`git blame` → single commit `1e63f8d`); `package.json` doesn't depend on `dispatch-optimizer`; zero `@adhd/dispatch-client` consumers repo-wide. The finding was recorded during the plan-vs-code audit against an intended-architecture diagram, not the actual file.

#### DEBT-WORKSPACE-TYPECHECK-001 — No `typecheck` target exists in the workspace, but dispatch-production dag.json guards invoke it

**Discovered:** 2026-07-02, during dispatch-production execution verification.

**Where:** docs/plan/dispatch-production/dag.json (multiple milestone guards); entire workspace (no typecheck target defined anywhere).

**Problem:** Multiple milestone guard strings in docs/plan/dispatch-production/dag.json (at minimum client-core, optimizer-core, orchestrator-core) include `npx nx typecheck <project>`, but no project and no plugin defines a typecheck target anywhere — nx reports "Cannot find configuration for task <project>:typecheck" — the guards are unrunnable as literally written and will fail the moment an orchestrator executes them mechanically. Verification to date substituted `npx tsc -p <project>/tsconfig.lib.json --noEmit` (clean).

**Fix direction:** Add a cached per-project typecheck target (tsc --noEmit against tsconfig.lib.json) to the dispatch packages — or a workspace-level inferred target — rather than editing guard strings; then prove each dag guard runs end-to-end.

**Status:** FIXED (2026-07-02) — cached typecheck targets added to the five dispatch packages; guard strings run as written.

#### SOX-PKG-001 / AMA-005 — RESOLVED UPSTREAM: `@adhd/sox-ingest` is now public

- Commit **`f4897aa P1(ingest-public): expose @adhd/sox-ingest public surface`** set `private: false`, removed the `"PRIVATE — never published to npm; only the memory domain composer may call this package"` invariant, and dropped the composer-only restriction from the description.
- **Consequence:** the governance blocker escalated for `agent-mcp-authoring` (`sox-ingest-publishable`) is satisfied. `@adhd/agent-store-prompts` may call it, and the 3-leaf publish set (`sox-embedding-provider`, `sox-vector-store`, `sox-ingest`) is now unblocked. `memory-core@0.3.0`'s hard pin on `@adhd/sox-ingest@0.1.0` is likewise publishable.
- **NOTE:** this landed via concurrent work _during_ this session — the package read `private: true` when first inspected. Re-verify before relying on it.

#### BUG-LINT-ANY-002 — prior `any`→`unknown` pass shipped two non-compiling packages

- **Discovered:** while verifying LINT-ANY-001. Commit `b1580fd6` ("commit pre-existing working-tree state") folded an earlier agent's `any`→`unknown` edits that silenced `no-explicit-any` **warnings** but were never type-checked against `tsc`. Because the rule reports as a _warning_ (exit 0), a green `nx lint` masked a red `nx build`.
- **Impact:**
  - `data-base-transforms` — 34 `tsc` errors (`collections.ts`, `function.ts`, `object.ts`, `regex.ts`, `stats.ts`): `unknown` values used in comparisons/indexing/spread without narrowing.
  - `ui-react-base-hooks` — 15 `tsc` errors (`use-file-download/index.ts` + `worker.ts`, `use-local-storage/index.stories.tsx`).
  - `data-query-engine` — build fails transitively (depends on `data-base-transforms`).
- **Separate logic regression (not `any`-related):** `regex.ts` `filterPatterns` gained a **duplicated `prefix: string` parameter** (TS2300), making its 5-arg call sites fail (TS2554 "expected 6, got 5"). The duplicate line was introduced by the same commit; before `b1580fd6` the signature had 5 params. Fix = delete the duplicate parameter line (restores original behaviour).
- **Resolution:** completed the migration properly — `unknown` retained (no reintroduced `any`), errors resolved with type-level narrowing/casts/generics only (no runtime change), duplicate `prefix` removed. All five packages now `lint` (0 `no-explicit-any`) + `build` + `test` clean.

#### BUG-ORCH-003 — `windowMessages` is pairing-unaware: it splits an `assistant` tool_calls message from its `tool` reply → hard provider 400

- **Where (shipping):** `@adhd/agent-mcp@2.0.1` (the published package, which is what `npx -y @adhd/agent-mcp@latest` actually runs) — `src/store/session-store.js:174` `windowMessages`, called from `src/engine/orchestrator.js:135-136` whenever `contextLimit > 0`.
- **Where (repo):** same defect, re-implemented in `packages/agent/agent-engine-orchestrator/src/engine/orchestrator.ts` (`windowMessages`).
- **Description:** the window walks history newest→oldest and stops when the next message doesn't fit. It has **no notion of assistant/tool pairing**. The wire format requires every `role: "tool"` message to be immediately preceded by the `assistant` message carrying the matching `tool_calls`. When the cut lands between a tool reply (kept) and the assistant that called it (dropped), the next provider call dies with `400 Messages with role 'tool' must be a response to a preceding message with 'tool_calls'`.
- **Proof (deterministic, not inferred):** negative-control unit test running the pre-fix function verbatim over `[system, user, assistant(tool_calls, large content), tool, user]` at limit 500 returns roles `system,user,tool,user` — the assistant is gone and its tool reply is retained. That is a literal orphan.
- **Live repro:** agent `typescript-deepseek` (openai provider, `deepseek-v4-flash`, filesystem+shell MCP), task `88b49d82-c497-41f2-9df8-99f1e413a550` — failed with the 400 above once its history grew past `ADHD_AGENT_CONTEXT_LIMIT` (30000, set in `~/.adhd/.env`).
- **Blast radius:** every agent that uses tools once its history exceeds the context limit — this is not DeepSeek-specific. The anthropic path shares the constraint (`tool_use`/`tool_result`) and is likely affected; NOT yet verified.
- **Fix:** windowing must treat an `assistant`-with-`toolCalls` message plus all of its `tool` replies as one **atomic unit**, kept or dropped together, dropping contiguously from the oldest end. Implemented in the repo (`groupIntoAtomicUnits` + rewritten `windowMessages`) with 6 unit tests in `packages/agent/agent-engine-orchestrator/src/__tests__/window-messages.test.ts`, verified red against the pre-fix code via negative control.
- **Status:** ✅ SHIPPED in 2.1.1 (published 2026-07-12). The pairing-aware fix (commit `b35075ee`) is an ancestor of the published 2.1.1 tag, so it now ships; the live repro (task `88b49d82`, 2026-07-11) predates the publish and ran on the 2.0.1 monolith. **Caveat:** not independently re-triggered post-publish — the 2026-07-15 `1c43f9da` session peaked at ~10.4K tokens, below the 30K `ADHD_AGENT_CONTEXT_LIMIT`, so trimming never fired. Prior status ("FIXED IN REPO / STILL SHIPPING BROKEN") was written pre-publish and is now stale.

#### BUG-ORCH-006 — the context limiter ignores the `tools` array, so it under-fires: real 43K contexts pass a 30K limit

- **Where:** `estimateTokens` (published `src/store/session-store.js:160`; repo equivalent in `agent-engine-orchestrator`). It sums only `messages` (content + toolCalls + toolResults) at ~4 chars/token.
- **Description:** every request also ships the `tools` array (the MCP tool schemas — filesystem + shell here) plus role/JSON framing, none of which the estimator counts. The estimate is therefore systematically below the true prompt size, and `ADHD_AGENT_CONTEXT_LIMIT` fires late or not at all.
- **Measured on the wire** (logging proxy between agent-mcp and DeepSeek, raw request bodies captured): with `ADHD_AGENT_CONTEXT_LIMIT=30000`, observed single-request `prompt_tokens` of **38,038**, then **43,187** — 44% over the configured cap — with windowing only beginning to trim at call 33 of 24-call run. The limit is not bounding the real context.
- **Fix direction:** estimate against the actual serialized request (messages + tools + framing), or better, key off the provider's own `prompt_tokens` from the previous response, which is exact and free — it is already in every response body.

- **Status:** SUPERSEDED by BUG-ORCH-008's redesign. Compaction now triggers off the provider-reported `prompt_tokens` (exact, includes the tools array) rather than the local char-estimate, so the estimator's tools-blindness no longer gates enforcement. The estimator (`estimateMessageTokens`) is retained only as a pre-first-call fallback and now counts tool payloads (from the ORCH-004 fix).

#### BUG-ORCH-008 — the context limiter DESTROYS the provider prefix cache, making token spend dramatically WORSE (measured: +154K full-price tokens in one run)

- **Where:** `windowMessages` (published `src/store/session-store.js:174`; repo equivalent in `agent-engine-orchestrator`), active whenever `ADHD_AGENT_CONTEXT_LIMIT > 0`.
- **Mechanism:** the Chat Completions API is stateless, so the full history is re-sent every model call. Providers make this affordable with **prefix caching** — an unchanged leading prefix is billed at a steep discount (DeepSeek reports `prompt_cache_hit_tokens` / `prompt_cache_miss_tokens` on every response). `windowMessages` enforces the limit by **dropping the OLDEST messages**, which mutates the shared prefix. The cache then misses on everything after the system prompt, and the entire context is re-billed at full price.
- **Measured on the wire** (raw request bodies + provider usage captured via a forwarding proxy, 24-call run, `ADHD_AGENT_CONTEXT_LIMIT=30000`):
  - Steady state, prefix intact: **93-100% cache hit**.
  - Exactly the 4 calls where the window trimmed the front (shared prefix collapsed from 28-34 messages to 1): **cache hit fell to 5-6%**.
  - Correlation is 1:1 — every prefix break is a cache bust, and no other call missed.
  - **Full-price tokens burned by those 4 busts: 154,224** (of 190,260 total miss tokens in the run — i.e. the limiter caused ~81% of all full-price input).
- **Net effect:** the mechanism deployed to _reduce_ token spend after the 710K incident is responsible for the large majority of the expensive (uncached) tokens. Turning `ADHD_AGENT_CONTEXT_LIMIT` off would very likely have _lowered_ cost in this run.
- **Fix direction:** never evict from the front while a prefix cache is in play. Options, best first:
  1. **Don't trim at all** until the real context (from the previous response's `prompt_tokens`, which is exact) approaches the model's actual window — then trim ONCE, in a large step, so the cost is amortized rather than paid every few calls.
  2. Evict by **summarizing/collapsing the middle** while keeping the leading prefix byte-identical.
  3. Cap the _inputs_ (tool-result size, tool-call count), which is where the growth actually comes from — see `FINDING-ORCH-007`.
- **Interaction:** this compounds `BUG-ORCH-006` (the estimator undercounts, so trims fire at unpredictable points) and `BUG-ORCH-003` (a trim can orphan a tool message → hard 400).
- **Design landed:** `docs/ideas/context-and-cache-strategy.md` — verifies all of the above independently against the raw wire capture (recomputed, not copied) and specifies a concrete replacement strategy (cap tool-result size at the source; trigger trimming off the provider's own `prompt_tokens` instead of the undercounting local estimator; when a trim is unavoidable, collapse the middle into one synthetic summary turn exactly once instead of evicting repeatedly from the front; per-model window config instead of one global scalar). Also shows the repo's already-landed pairing-aware `windowMessages` fix (§4 of that doc) does **not** resolve this bug — it still evicts from the front, so it still busts the cache; it only fixes `BUG-ORCH-003`/`004`, not `BUG-ORCH-008`.

- **Status:** ✅ SHIPPED in 2.1.1 (published 2026-07-12; live-confirm evidence under BUG-ORCH-009). Was: FIXED IN REPO (unpublished). Replaced front-eviction with cache-preserving compaction (`engine/context-window.ts`): history grows append-only; only when the PROVIDER-reported context (`usage.inputTokens`) crosses 75% of the model's TRUE window (`contextWindowFor`) does the loop compact the middle into ONE summary message via the provider, preserving the stable system head + recent tail. Rare + prefix-stable, so the cache survives between compactions. Wired into `orchestrator.ts` loop; `decideCompaction`/`compactMessages` fully unit-tested (`context-window.test.ts`, 12) incl. no-orphan tail selection and best-effort fallback when the summariser throws. CAVEAT: the end-to-end trigger against a live model at 75%-of-window is not exercised by an automated test (would need a multi-hundred-K real context); the compaction logic itself is deterministically tested via an injected summariser.

#### BUG-AGENTMCP-003 — the @adhd/agent-\* family ships source + test files to npm (no/loose `files` allowlist)

- **Discovered:** 2026-07-11 during the 2.1.0 family-release dry-run (`nx release publish --dry-run`). The `@adhd/agent-mcp` tarball (60 files, 426.9 kB unpacked) includes `src/**/*.ts` and every test file — `src/__tests__/tool-advertisement.test.ts`, `src/__tests__/integration/*.e2e.test.ts`, `wiring.test.ts`, etc.
- **Scope (all 9 family packages):**
  - **No `files` field at all → ships the ENTIRE package dir** (src, tests, tsconfig, vite.config, project.json, coverage, …): `@adhd/agent-mcp`, `@adhd/agent-base-types`.
  - **`files: ["src"]` / `["src","drizzle"]` → ships raw TS source INCLUDING `src/**tests**/**`** (tests live under src): `agent-store-runtime`, `agent-store-prompts`, `agent-engine-orchestrator`, `agent-engine-compiler`, `agent-core-policy`, `agent-core-provider`, `agent-store-tools`.
  - None have a `.npmignore`.
- **Why it matters:** ships test code, integration/e2e harnesses, and build config to consumers; bloats install size; and (VERIFY) if `main`/`exports` point at compiled `dist/**` while `files` only whitelists `src`, the published package may ship sources without the built JS its entrypoints reference — a potential broken-install risk, not just cosmetic. Confirm each package's `main`/`exports` target is actually included in its `files` set.
- **Fix direction:** give every publishable family package an explicit `files` allowlist scoped to shipped runtime artifacts (built `dist` or the intended `src` + type decls), excluding `**/__tests__/**`, `*.test.*`, `*.spec.*`, `*.e2e.*`, and dev config. Add a repo-level publish check (e.g. `npm pack --dry-run` assertion) so a test file in a tarball fails CI.
- **Deliberately NOT fixed in the 2.1.0 release prep:** changing the packaging shape immediately before a first-time coordinated 9-package publish risks introducing a new breakage; the release was left matching the established (published 2.0.1) shape. Do this as a focused follow-up with per-package `npm pack --dry-run` verification.
- **Revalidation (2026-07-15, Haiku):** STILL-REAL, and now **live on npm**. `@adhd/agent-mcp@2.1.1` and `@adhd/agent-base-types@2.1.0` ship with **no `files` field** (whole-dir publish incl. tests/docs/drizzle); **3 more** packages also lack it — `agent-generator-plugin`, `agent-plugin-budget`, `agent-plugin-sanitize`. The broken-install sub-claim did NOT reproduce: the 7 registry-family packages (`agent-core-*`, `agent-engine-*`, `agent-store-*`) correctly exclude tests via tsconfig, so their `files:["src"]` is safe. Net: 5 packages need an explicit `files` allowlist; two are already published bloated.
- **FIXED (2026-07-15/16).** All 5 packages now have an explicit, verified `files` allowlist in their source `package.json` (`entrypoint/agent-mcp`, `packages/agent/{agent-base-types,agent-generator-plugin,agent-plugin-budget,agent-plugin-sanitize}`), none has a `.npmignore` fighting it. Per-package before→after tarball file counts (fresh `nx build` → `npm pack --dry-run` from the built `dist/{projectRoot}`, the exact dir `nx release publish` packs from): `agent-mcp` 99→83 (dropped 8 compiled test-helper files under `src/__tests__/integration/**` plus 7 internal `docs/marketing/**` catalog docs that were also leaking via the \*.md asset glob — not test files but not intended for consumers either), `agent-base-types` 8→10 (net gain: no test leak existed, but `README.md`/`CHANGELOG.md` were never being copied to dist at all — see BUILD-CONSIST-010 below — now fixed and correctly gated by `files`), `agent-generator-plugin` 5→27 (see BUG-AGENTMCP-007 — this package's own generator manifest/templates/factory were never shipping at all; now fully functional), `agent-plugin-budget` 4→6, `agent-plugin-sanitize` 4→5 (README added; both also had a broken `exports`/`module` target — see BUG-AGENTMCP-008). Negative-control proof: reverting `agent-mcp`'s `files` field on the built dist reproduces the original bug exactly (npm pack --dry-run → 99 files incl. the 8 test-helper artifacts, gate goes red); restoring it goes green again.
- **Verification gate added:** `scripts/check-publish-hygiene.mjs` — for each package, builds are assumed fresh (wired via `dependsOn` on each project's own `build` target), then runs `npm pack --dry-run --json` from the built `packageRoot` and asserts (a) zero `__tests__/`, `*.test.*`, `*.spec.*`, `*.e2e.*`, `vite.config.*`, `project.json`, `tsconfig*.json` entries (with a narrow, explicit per-package exemption for `agent-generator-plugin`'s own `src/generators/*/__files__/**` scaffold-template payload, whose filenames legitimately contain those substrings, e.g. `skeleton.test.ts__tmpl__` — proven NOT to mask a real leak elsewhere), and (b) every declared `main`/`module`/`typings`/`exports.*` target physically exists in the tarball. Wired as the nx target `@adhd/source:check-publish-hygiene` (also `npm run check:publish-hygiene`); exit code is the sole pass/fail signal (never the printed text). Ran end-to-end via the real wired target: exit 0, all 5 packages PASS.
- **⚠️ Two packages are already LIVE on npm with the old, unfixed packaging — `@adhd/agent-mcp@2.1.1` and `@adhd/agent-base-types@2.1.0` — and NEED A PATCH RELEASE for this fix to reach consumers.** This session did NOT publish (per instruction — human approval required for any publish).
- **Status:** FIXED IN REPO (unpublished for the 2 live packages). Human approval + patch release required for `agent-mcp`/`agent-base-types` to actually reach npm consumers; `agent-generator-plugin`/`agent-plugin-budget`/`agent-plugin-sanitize` were never published, so the fix lands with their first release.

#### BUG-AGENTMCP-007 — `@adhd/agent-generator-plugin`'s Nx generator was completely non-functional; would have published broken (same root cause as the already-fixed `BUG-APIGEN-006`)

- **Discovered:** 2026-07-15/16, while verifying BUG-AGENTMCP-003's "main/exports target must be inside `files`" requirement for this package — the `generators` field (`./generators.json`) referenced a `factory` path (`./src/generators/registry-package/generator`) that did not exist ANYWHERE in `dist/packages/agent/agent-generator-plugin`, built or not.
- **Root cause:** `project.json`'s `build` target used `@nx/vite:build`, whose schema has **no `assets` option at all** (confirmed against `node_modules/@nx/vite/src/executors/build/schema.json`) — so the project.json's `assets` array (`generators.json`, `**/__files__/**/*`, `**/schema.json`) was silently a no-op on every build, and Vite's single-entry Rollup bundle (`src/index.ts` → `index.js`/`index.mjs`) has no mechanism to preserve `src/generators/registry-package/generator.js` as a standalone file at the exact relative path `generators.json`'s `factory`/`schema` fields require — Nx's generator loader `require()`s that path directly, independent of the package's `main` export. Net effect: `nx generate @adhd/agent-generator-plugin:registry-package` would fail with a module-not-found error on any real install. **This is the identical defect class already discovered and fixed for `apigen-generator-nx`** (`BUG-APIGEN-006`, resolved 2026-07-04: same wrong executor, same fix).
- **Fix (2026-07-16):** applied the exact proven `apigen-generator-nx` remedy — `project.json`'s `build` executor changed `@nx/vite:build` → `@nx/js:tsc` (per-file compilation, mirrors `src/` structure, and DOES honor `assets`); `package.json` `main`/`typings` repointed to `./src/index.js`/`./src/index.d.ts` (dropped the phantom `module: "./index.mjs"` — tsc emits one CJS output, not a separate ESM bundle); added `tslib` to `dependencies` (required by `@nx/dependency-checks` lint once tsc's `importHelpers` emits a runtime import). `vite.config.ts`'s now-dead `build` block/plugin usage documented as retained only for the `test` target.
- **Verified end-to-end (exit 0), not just file-presence:** resolved `generators.json`'s `factory`/`schema` fields exactly as Nx's own generator loader does (`require()` relative to the built package root), then invoked `registryPackageGenerator(tree, {name:'smoke-test'})` against a real `@nx/devkit` `createTreeWithEmptyWorkspace()` `Tree` — confirmed it writes `project.json`, `package.json`, and `drizzle.config.ts` into the in-memory tree. This drives the real artifact through the exact resolution path a consumer's `nx generate` would use, not a bypass.
- **Status:** FIXED. Not yet published (package is at `0.0.1`, never released) — this blocks nothing live, but would have blocked the FIRST publish from ever producing a working generator.

#### BUG-AGENTMCP-008 — `@adhd/agent-plugin-budget` and `@adhd/agent-plugin-sanitize` declared a `module`/`exports.import` target (`./index.mjs`) that their own build NEVER PRODUCES, and an `exports.require` target (`./index.js`) that is actually the ESM build

- **Discovered:** 2026-07-15/16, verifying BUG-AGENTMCP-003's "confirm the package's own main/exports target is actually included in files" requirement — went one level deeper and checked whether the declared targets are even the RIGHT files, not just present-or-absent.
- **Root cause:** both packages set `"type": "module"` in `package.json`. Under Vite library-build's format-naming convention, `"type":"module"` flips the default extensions: the `es` format emits `.js` (not `.mjs`) and the `cjs` format emits `.cjs` (not `.js`) — confirmed by inspecting the actual build output (`index.js` + `index.cjs`, no `index.mjs` ever produced) against `vite.config.ts` (`formats: ['es','cjs']`, no explicit `fileName` override per format). The `package.json` `module`/`exports.import` fields were apparently copy-pasted from a template written for the OPPOSITE convention (no `type:module`), so: (1) `module`/`exports.import: "./index.mjs"` pointed at a file that never exists — any ESM-aware bundler/Node `exports` resolution would hard-fail; (2) `exports.require: "./index.js"` pointed at the file that is actually ESM source — `require()` on it would throw `ERR_REQUIRE_ESM`. Both packages were fully broken for BOTH import styles, despite `main`/`typings` looking superficially fine.
- **Fix (2026-07-16):** `main: "./index.cjs"`, `module`/`exports.import: "./index.js"`, `exports.require: "./index.cjs"`, `exports.types` unchanged (`./index.d.ts`) — matches the files Vite actually emits. Verified via the `check-publish-hygiene.mjs` gate: all 3 `exports.*` targets + `main` + `module` now physically present in the packed tarball for both packages.
- **Impact assessment:** neither package is published (`0.0.1`/`0.0.2`), and nothing in-repo imports them via the npm-resolved `exports` map (internal consumers resolve via `tsconfig.base.json` `paths` straight to `src/index.ts`, unaffected) — so this was caught before it could break a real consumer, but would have on first publish.
- **Status:** FIXED.

#### BUILD-CONSIST-010 — 4 vite-built `agent-*` packages (`agent-base-types`, `agent-generator-plugin`, `agent-plugin-budget`, `agent-plugin-sanitize`) never shipped `README.md`/`CHANGELOG.md` — `@nx/vite:build` ignores `project.json`'s `assets` option entirely

- **Discovered:** 2026-07-15/16, verifying BUG-AGENTMCP-003 — after adding `files` allowlists, `CHANGELOG.md` disappeared from `agent-mcp`'s tarball (caught by re-diffing before/after file lists) and `README.md` was absent from all 4 vite-built packages' `dist/` outright (not merely excluded by `files` — physically never copied). npm's "always-included regardless of `files`" whitelist is only `package.json`/`README`/`LICENSE`/the `main` file — **not** `CHANGELOG.md`, which several of these packages have.
- **Root cause:** identical to the ALREADY-DOCUMENTED comment in `tools/vite-copy-readme.mjs` (written for the `apigen-*` family): `@nx/vite:build`'s schema has no `assets` option, so `project.json`'s `"assets": ["*.md"]` is a silent no-op for every vite-built package. The `apigen-*` family already works around this via a `copyReadme(__dirname)` vite plugin wired into each of their 19 `vite.config.ts` files — the `agent-*` family's vite-built packages never got the same treatment.
- **Fix (2026-07-16):** generalized `tools/vite-copy-readme.mjs`'s existing `copyReadme()` into a new `copyDocFiles(root, filenames=['README.md','CHANGELOG.md'])` (kept `copyReadme` as a thin wrapper — zero behavior change for the 19 existing `apigen-*` consumers), wired `copyDocFiles(__dirname)` into all 4 agent packages' `vite.config.ts`. Added `CHANGELOG.md`/`AGENTS.md`/`README.md`... to each affected package's `files` allowlist as needed (only where the source file actually exists — `agent-generator-plugin`/`agent-plugin-sanitize` have no `CHANGELOG.md` yet, so nothing was added for those). Verified: `agent-base-types` and `agent-plugin-budget` tarballs now include `README.md` + `CHANGELOG.md`; `agent-generator-plugin`/`agent-plugin-sanitize` tarballs now include `README.md`.
- **Status:** FIXED.

#### BUG-REPO-PRECOMMIT-PARTIAL-STAGE-001 — the pre-commit hook's `nx affected -t lint --fix` re-stages a FULL file, defeating deliberate partial/cached-patch staging and sweeping in concurrent agents' unrelated uncommitted work

- **Discovered:** 2026-07-20, in `.worktrees/apigen-v1-retirement` while landing BUG-APIGEN-033, alongside a concurrent agent (BUG-APIGEN-029) mid-editing the SAME file (`packages/apigen/apigen-core-client/src/lib/extract.ts`).
- **Detail:** to avoid sweeping another agent's in-flight, non-overlapping hunks into an unrelated commit, `git apply --cached <patch-with-only-my-hunks>` was used to stage exactly the intended 4 hunks in a 7-hunk working-tree file, leaving the other 3 hunks (a different agent's `hoistNestedDefs` WIP) correctly unstaged. `git commit -m "..." -- <exact files>` was then used per the repo's own explicit-pathspec convention. The pre-commit hook still ran `nx affected -t lint --fix` against the project containing the staged file; ESLint's `--fix` operates on the **working-tree** copy (which still had all 7 hunks, since only the index had been partially staged) and the hook's own "auto-fixed and re-staging" step then `git add`'d the file wholesale — silently re-staging the FULL working-tree content (all 7 hunks) right before the commit was created, overwriting the deliberately-partial index. The resulting commit (`56c2e118`) contained an unrelated agent's untested, in-progress code under the wrong commit message. Caught immediately by inspecting `git show --stat HEAD` / `git diff HEAD~1 HEAD` before reporting done, and corrected with a same-session follow-up commit (`851e0a9b`) that reverse-applied just the swept-in hunks and reapplied them to the working tree only (uncommitted), restoring the other agent's WIP byte-for-byte with zero data loss.
- **Why it matters:** the repo's own explicit-pathspec / no-`git add -A` convention (this file's own guidance, repeated in multiple agent-facing docs) is specifically meant to prevent exactly this class of incident when several agents share a worktree — but a pre-commit hook that unconditionally re-stages whatever `eslint --fix` touches on disk bypasses that protection entirely, regardless of how carefully the caller staged the index beforehand. Any agent using a cached/partial patch to avoid sweeping a concurrently-edited shared file is silently defeated by this hook, with no warning at commit time (the hook reports success, not "note: this file had more staged than you asked for").
- **Fix direction:** the hook's auto-fix/re-stage step should diff `eslint --fix`'s post-fix file content against the ORIGINALLY-staged (pre-hook) index blob and only re-add the delta introduced by the fix itself (or refuse to auto-stage a file whose pre-hook staged content didn't already match the full working-tree content) — never blindly `git add` the whole file. At minimum, the hook should warn loudly when a file it's about to re-stage has staged content that differs from its working-tree content BEFORE the fix step runs, since that's precisely the partial-staging signal it's currently destroying.
- **Status:** FIXED on main 2026-07-20 (commit `8e6fd54b`) — root-fix, not the delta-patch above: `.githooks/pre-commit` gate 2 no longer runs `--fix` or `git add`s anything (verify-only; a lint failure prints the standalone `npx nx affected -t sync-deps` fix for the user to run/review/stage). Since the hook never mutates or re-stages a file, this failure class is structurally eliminated. (Note: the shared-index sweep from a _concurrent agent's_ non-pathspec `git commit` is a distinct, still-live hazard — mitigation is `git commit -- <paths>`, documented for agents; not a hook issue.)

#### BUG-NX-RUNMANY-DRYRUN-NOT-PROPAGATED-TO-DEPENDENCY-TASKS-001 — `nx run-many -t version --projects=A,B --dryRun` (and even a single `nx run A:version --dryRun`) does NOT propagate `--dryRun` to the dependency tasks `^version` pulls in — they run with the schema default and really write

- **Discovered:** 2026-07-22, live, while proving `^version`'s real topological ordering for `BUILD-TOOLING-VERSION-SYNC-DEPS-001` below. Ran `npx nx run-many -t version --projects=agent-store-runtime,agent-engine-orchestrator --dryRun --parallel=2` expecting a fully read-only proof.
- **Detail:** Nx's `--dryRun` CLI override only applies to the tasks matching the explicitly requested `--projects`/`--target` selector. The 46 dependency tasks `^version` auto-included in the same run (every internal `@adhd/*` package agent-store-runtime/agent-engine-orchestrator transitively depend on) did **not** receive the override and ran the executor's schema default (`dryRun: false`) — confirmed by the log: the 2 explicitly-named projects' lines carried `[dry-run]`, the other 46 did not. 10 of those (`agent-base-types`, `agent-core-env`, `agent-core-policy`, `agent-core-provider`, `agent-engine-compiler`, `agent-store-prompts`, `agent-store-tools`, `environment-base-spec`, `environment-builder`, `environment-core-node`) had a real change to bump and were **actually written to disk** — including a real internal-`@adhd/*`-range sync (`environment-builder`/`environment-core-node`'s `@adhd/environment-base-spec` range, `agent-core-env`'s `@adhd/environment` range) from the new Change-1 reconciliation step. Caught immediately via `git status --porcelain` (these 10 files were clean at session start per the task's own baseline) and reverted with `git restore -- <path>` per file (verified byte-identical to the pre-run `git diff` afterward) — no lasting effect, but a real near-miss: an invocation that _looks_ fully read-only silently was not, for anything not in the explicit `--projects` list.
- **Impact:** any scoped or single-project `--dryRun` version invocation is unsafe for anything beyond the exact named project(s) — a real risk for anyone (human or agent) who reasonably expects `--dryRun` to make the WHOLE invocation read-only. The unscoped `pnpm run build && npx nx run-many -t version --dryRun` (no `--projects` filter — every project is already explicitly targeted, nothing is dependency-pulled) is NOT affected.
- **Fix applied (mitigation, not an Nx core fix):** `tools/nx-plugins/build/executors/version/impl.js`'s `run()` now treats dry-run as `!!options.dryRun || process.env.ADHD_NX_VERSION_DRY_RUN === '1'` — the env var is honored uniformly by every task in a single nx invocation (nx's task workers inherit the parent process's env, unlike CLI-override propagation) and is a true belt-and-braces guarantee regardless of how the task got included. `package.json`'s `release:dry` script now sets it. `PUBLISHING.md` and `tools/nx-plugins/build/README.md` document the gap and the required env var for any scoped/single-project dry run. Regression test: `tools/nx-plugins/build/executors/version/impl.spec.mjs` — `"ADHD_NX_VERSION_DRY_RUN=1 env var forces dry-run behavior even when options.dryRun is NOT set"` — proves the env var alone (with `options.dryRun` deliberately omitted, simulating a task Nx failed to propagate the flag to) still blocks the write and routes reconciliation through `sync-deps-check`, not `sync-deps`. Re-verified live afterward: the SAME `--projects=agent-store-runtime,agent-engine-orchestrator --dryRun` invocation, now with `ADHD_NX_VERSION_DRY_RUN=1` set, showed `[dry-run]` on all 48 tasks and left every file byte-identical (`md5` before/after matched).
- **Not fixed (upstream/out of scope):** Nx's own CLI-override-to-dependency-task propagation behavior itself is unchanged (would require an Nx core change or a different task-graph API); the env var is a robust workaround specific to this repo's custom executor, not a general Nx fix.
- **Status:** MITIGATED. Cross-links: `BUILD-TOOLING-VERSION-SYNC-DEPS-001` (CHANGELOG.md).
- Citations: [main, claude, session-2026-07-22-build-tooling, 1: tools/nx-plugins/build/executors/version/impl.js (dryRun computation + header comment); 2: tools/nx-plugins/build/executors/version/impl.spec.mjs (env-var regression test); 3: live terminal — `npx nx run-many -t version --projects=agent-store-runtime,agent-engine-orchestrator --dryRun --parallel=2` (unmitigated: 10 real writes) vs the same command with `ADHD_NX_VERSION_DRY_RUN=1` (all 48 tasks `[dry-run]`, zero writes, md5-verified); 4: package.json `release:dry`; 5: PUBLISHING.md "Scoped/single-project `--dryRun`…" callout]

#### BUG-REPO-PRECOMMIT-NX-NONINTERACTIVE-001 — any `nx` CLI invocation fails outright ("NX Failed to process project graph") in a non-interactive shell without `CI=true` — including the pre-commit hook's own `nx affected -t lint` call

- **Discovered:** 2026-07-22, while committing the `BUILD-TOOLING-VERSION-SYNC-DEPS-001` BACKLOG entry itself — `git commit -- BACKLOG.md` failed at Gate 2 (`nx affected -t lint`) with `NX Failed to process project graph`, twice in a row.
- **Detail:** Root-caused, NOT assumed: `npx nx affected --target=lint --files="BACKLOG.md"` **run manually outside the hook** failed identically without `CI=true` set, and succeeded immediately with it. To rule out any connection to this session's `BUILD-TOOLING-VERSION-SYNC-DEPS-001` work (lint/sync-deps wiring, nx.json edits), reproduced on a **completely vanilla `npx nx show projects`** (no lint, no sync-deps, no target at all) — same failure without `CI=true`, same success with it. This is Nx's own CLI defaulting to some interactive behavior (most likely Nx Cloud connection prompting/telemetry) that fails hard rather than degrading gracefully when stdin isn't a real TTY (as in a git hook, or this session's tool-mediated shell) — pre-existing, unrelated to any change in this session.
- **Impact:** the pre-commit hook's Gate 2 (`.githooks/pre-commit`, `npx nx affected --target=lint`) had NO `CI=true` and was therefore exposed to this failure on every commit run from a shell where Nx hasn't already been "warmed" non-interactively — a false-negative "lint failed" that's actually "nx couldn't even start," indistinguishable from a real lint error in the hook's own error message.
- **Fix applied:** `.githooks/pre-commit`'s Gate 2 now runs `CI=true npx nx affected --target=lint --files="$files"` (this session, alongside the unrelated `BUILD-TOOLING-VERSION-SYNC-DEPS-001` Gate-2 changes already touching this exact line).
- **Status:** FIXED for the pre-commit hook. Cross-links: `BUILD-TOOLING-VERSION-SYNC-DEPS-001`. **Not otherwise investigated** — root cause of Nx's own non-interactive failure mode (which prompt/telemetry check specifically, why it errors instead of skipping) is unconfirmed; anyone hitting `NX Failed to process project graph` elsewhere in this repo should try `CI=true` before assuming a real project-graph defect.
- Citations: [main, claude, session-2026-07-22-build-tooling, 1: .githooks/pre-commit (CI=true fix, Gate 2); 2: live terminal — `npx nx show projects` fails without CI=true / succeeds with it, reproduced 3x; 3: live terminal — `git commit -- BACKLOG.md` failing at Gate 2 twice before the fix]

## 2.2.0 (2024-12-14)

This was a version bump only, there were no code changes.

## 2.1.1 (2024-12-12)

This was a version bump only, there were no code changes.

## 2.1.0 (2024-08-13)

This was a version bump only, there were no code changes.

# 2.0.0 (2024-08-13)

This was a version bump only, there were no code changes.

## 1.1.0 (2024-05-28)

This was a version bump only, there were no code changes.

# 1.0.0 (2024-05-28)

This was a version bump only, there were no code changes.

## 0.7.0 (2024-05-28)

This was a version bump only, there were no code changes.

## 0.6.0 (2024-05-28)

This was a version bump only, there were no code changes.

## 0.5.0 (2024-05-28)

This was a version bump only, there were no code changes.

## 0.4.0 (2024-05-28)

This was a version bump only, there were no code changes.

## 0.3.0 (2024-05-28)

This was a version bump only, there were no code changes.

## 0.2.0 (2024-05-28)

This was a version bump only, there were no code changes.

## 0.1.0 (2024-05-28)

This was a version bump only, there were no code changes.
