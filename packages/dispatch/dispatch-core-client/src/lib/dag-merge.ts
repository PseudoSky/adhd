import type { DagJson, DispatchLogEntry, OperationDag } from '@adhd/dispatch-base-spec';

/**
 * Structural equality over plain JSON values (the only values a dag.json holds).
 * Key order is irrelevant. Kept local because this package is `platform:shared`
 * and cannot import `node:util`.
 */
function sameJson(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) {
    return false;
  }
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((v, i) => sameJson(v, b[i]));
  }
  const ao = a as Record<string, unknown>;
  const bo = b as Record<string, unknown>;
  const ak = Object.keys(ao);
  const bk = Object.keys(bo);
  return ak.length === bk.length && ak.every((k) => k in bo && sameJson(ao[k], bo[k]));
}

const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

/**
 * Merges the entries of one id-keyed collection three ways. `key` names an
 * entry; entries the working copy added or changed (relative to `base`) are
 * written over `fresh`, entries it removed are removed from `fresh`, and every
 * other entry — including entries only `fresh` has — is left exactly as `fresh`
 * has it. New entries are appended, so the relative order `fresh` has is kept.
 */
function mergeEntries<T>(
  base: readonly T[],
  working: readonly T[],
  fresh: readonly T[],
  key: (entry: T) => string
): T[] {
  const baseByKey = new Map(base.map((e) => [key(e), e]));
  const workingKeys = new Set(working.map(key));
  const changed = new Map<string, T>();
  for (const entry of working) {
    const k = key(entry);
    const before = baseByKey.get(k);
    if (before === undefined || !sameJson(before, entry)) changed.set(k, entry);
  }

  const out: T[] = [];
  const placed = new Set<string>();
  for (const entry of fresh) {
    const k = key(entry);
    if (baseByKey.has(k) && !workingKeys.has(k)) continue; // removed by the working copy
    out.push(clone(changed.get(k) ?? entry));
    placed.add(k);
  }
  for (const [k, entry] of changed) {
    if (!placed.has(k)) out.push(clone(entry));
  }
  return out;
}

/**
 * Three-way merge of a long-lived working copy onto a freshly re-read document
 * (19e60859). `base` is the document as the working copy last saw it on disk,
 * `working` is the working copy after its in-memory mutations, `fresh` is what
 * is on disk right now. The result is `fresh` with only the working copy's own
 * changes (`working` vs `base`) applied, so an edit another writer landed in
 * the meantime is kept. Granularity:
 *
 * - `milestones` (by slug), `operations` (by id) and `dispatch_log` (by id) are
 *   merged per entry; an entry the working copy changed replaces the entry in
 *   `fresh` as a whole.
 * - every other top-level field is merged per field.
 *
 * Pure: none of the three inputs is mutated, and the result shares no
 * references with them.
 */
export function mergeDagChanges(base: DagJson, working: DagJson, fresh: DagJson): DagJson {
  const out = clone(fresh) as unknown as Record<string, unknown>;
  const baseRec = base as unknown as Record<string, unknown>;
  const workingRec = working as unknown as Record<string, unknown>;

  const handled = new Set(['milestones', 'operations', 'dispatch_log']);
  const fields = new Set([...Object.keys(baseRec), ...Object.keys(workingRec)]);
  for (const field of fields) {
    if (handled.has(field)) continue;
    if (sameJson(baseRec[field], workingRec[field])) continue;
    if (field in workingRec) out[field] = clone(workingRec[field]);
    else delete out[field];
  }

  const milestones = { ...fresh.milestones };
  for (const slug of new Set([
    ...Object.keys(base.milestones),
    ...Object.keys(working.milestones),
  ])) {
    const before = base.milestones[slug];
    const after = working.milestones[slug];
    if (after === undefined) {
      if (before !== undefined) delete milestones[slug];
    } else if (before === undefined || !sameJson(before, after)) {
      milestones[slug] = after;
    }
  }
  out['milestones'] = clone(milestones);

  const asArray = (ops: DagJson['operations']): OperationDag[] =>
    Array.isArray(ops) ? ops : Object.values(ops);
  out['operations'] = mergeEntries(
    asArray(base.operations),
    asArray(working.operations),
    asArray(fresh.operations),
    (op) => op.id
  );
  out['dispatch_log'] = mergeEntries<DispatchLogEntry>(
    base.dispatch_log,
    working.dispatch_log,
    fresh.dispatch_log,
    (entry) => entry.id
  );

  return out as unknown as DagJson;
}
