/**
 * shape.ts — recognises JSON documents that are not dispatch DAGs.
 *
 * A dispatch DAG carries top-level `milestones` and `operations`. Other
 * documents live next to it under `docs/plan/` (plan-state-machine plans with
 * `nodes`/`phases`), and an operator can point any dag command at any file.
 * Every reader of a dag path (the serializer, the client, the CLI commands, the
 * validator) uses this one description, so each says the same thing.
 */

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

const PLAN_STATE_MACHINE_NODE_KINDS = new Set(['work', 'audit']);

/**
 * True for a plan-state-machine plan: `nodes` (an object of work/audit nodes
 * with a `guard`), a `phases` array, and no `operations`. A legacy v2 dispatch
 * DAG also names its milestones `nodes`, but it always carries `operations`, so
 * the absent `operations` is the discriminator and legacy DAGs still migrate.
 */
export function isPlanStateMachineDag(doc: unknown): boolean {
  if (!isObject(doc)) return false;
  if (doc['operations'] !== undefined) return false;
  const nodes = doc['nodes'];
  if (!isObject(nodes) || !Array.isArray(doc['phases'])) return false;
  return Object.values(nodes).some(
    (n) =>
      isObject(n) &&
      (typeof n['guard'] === 'string' ||
        (typeof n['kind'] === 'string' && PLAN_STATE_MACHINE_NODE_KINDS.has(n['kind'])))
  );
}

/**
 * Why `doc` cannot be read as a dispatch DAG, or `null` when its top-level
 * shape is acceptable (an object `milestones` plus an `operations` array or
 * object). Shape only: field-level problems are `validateDagJson`'s job.
 */
export function describeNonDispatchDag(doc: unknown): string | null {
  if (isPlanStateMachineDag(doc)) {
    return (
      'not a dispatch DAG: this file is a plan-state-machine plan (nodes/phases), not a dispatch DAG. ' +
      'A dispatch DAG has top-level "milestones" (object) and "operations" (array or object keyed by id).'
    );
  }
  if (!isObject(doc)) {
    return 'not a dispatch DAG: the document root must be an object with top-level "milestones" (object) and "operations" (array or object keyed by id).';
  }
  const ops = doc['operations'];
  const opsOk = Array.isArray(ops) || isObject(ops);
  if (!isObject(doc['milestones']) || !opsOk) {
    return 'not a dispatch DAG: expected top-level "milestones" (object) and "operations" (array or object keyed by id).';
  }
  return null;
}
