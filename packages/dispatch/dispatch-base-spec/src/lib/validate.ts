/**
 * validate.ts — Structural validators for dag.json and snapshot output.
 */

import type {
  DagJson,
  DagSnapshot,
  MilestoneStatus,
  OperationStatus,
  ValidationError,
  ValidationResult,
  ShapeOpType,
} from './types.js';
import { isValidOpForKind } from './types.js';
import { LANE_NAMES, unsatisfiedLaneGroups } from './lanes.js';
import { describeNonDispatchDag, isPlanStateMachineDag } from './shape.js';

export { describeNonDispatchDag, isPlanStateMachineDag };

const VALID_MILESTONE_STATUSES = new Set<MilestoneStatus>([
  'pending',
  'pending-surfaced',
  'in_progress',
  'complete',
  'failed',
  'skipped',
  // HITL suspension (03145a46): a milestone whose sessioned task parked at
  // awaiting_input. Must be accepted by the snapshot validator (set when the
  // optimizer derives the status from a dispatch_log `suspension`).
  'awaiting_input',
]);
const VALID_OPERATION_STATUSES = new Set<OperationStatus>([
  'pending',
  'in_progress',
  'complete',
  'failed',
  'skipped',
]);
const VALID_OPERATION_TYPES = new Set(['automated', 'tool-call', 'generative']);
const VALID_PROVIDERS = new Set([
  'anthropic', 'openai', 'deepseek', 'google', 'local', 'claudecli', 'teammate',
]);
const VALID_SHAPE_KINDS = new Set([
  'function',
  'interface',
  'type',
  'class',
  'enum',
  'const',
  'script',
  'config',
  'env',
  'schema',
  'manifest',
  'doc',
  'structured-output',
]);

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}
function isString(v: unknown): v is string {
  return typeof v === 'string';
}
function err(path: string, message: string, value?: unknown): ValidationError {
  return { path, message, value };
}

function detectCycle(
  milestones: Record<string, { depends_on: string[] }>
): { slug: string }[] | null {
  const slugs = Object.keys(milestones);
  const inDegree = new Map<string, number>();
  const children = new Map<string, string[]>();
  for (const slug of slugs) {
    inDegree.set(slug, 0);
    children.set(slug, []);
  }
  for (const slug of slugs) {
    for (const dep of milestones[slug]?.depends_on ?? []) {
      if (!milestones[dep]) continue;
      children.get(dep)?.push(slug);
      inDegree.set(slug, (inDegree.get(slug) ?? 0) + 1);
    }
  }
  const queue = slugs.filter((s) => (inDegree.get(s) ?? 0) === 0);
  const visited = new Set<string>();
  while (queue.length > 0) {
    const slug = queue.shift();
    if (slug === undefined) continue;
    visited.add(slug);
    for (const child of children.get(slug) ?? []) {
      const d = (inDegree.get(child) ?? 1) - 1;
      inDegree.set(child, d);
      if (d === 0) queue.push(child);
    }
  }
  if (visited.size !== slugs.length)
    return slugs.filter((s) => !visited.has(s)).map((slug) => ({ slug }));
  return null;
}

/**
 * Validates `dispatch_log[].turns[]` shape. Additive per DEBT-DISPATCH-008:
 * `model_calls` is optional/nullable, so every dag.json written before that
 * field existed remains valid — this only rejects entries that are
 * malformed independent of `model_calls` (wrong types, missing required
 * fields), never a turn that simply omits `model_calls`.
 *
 * `provider` IS validated here against the closed `VALID_PROVIDERS` enum
 * (includes 'claudecli' and 'teammate', both real production values) —
 * see DEBT-DISPATCH-019.
 */
function validateDispatchLogTurns(
  entries: unknown[],
  errors: ValidationError[]
): void {
  for (const entry of entries) {
    if (!isObject(entry)) continue;
    const entryId = isString(entry['id']) ? entry['id'] : '?';
    const provider = entry['provider'];
    if (!isString(provider) || !VALID_PROVIDERS.has(provider)) {
      errors.push(err(`dispatch_log[${entryId}].provider`, 'invalid provider', provider));
    }
    const turns = entry['turns'];
    if (!Array.isArray(turns)) {
      errors.push(
        err(`dispatch_log[${entryId}].turns`, 'must be an array', turns)
      );
      continue;
    }
    for (let i = 0; i < turns.length; i++) {
      const t = (turns as unknown[])[i];
      const path = `dispatch_log[${entryId}].turns[${i}]`;
      if (!isObject(t)) {
        errors.push(err(path, 'must be an object', t));
        continue;
      }
      if (
        typeof t['turn'] !== 'number' ||
        !Number.isInteger(t['turn']) ||
        (t['turn'] as number) < 1
      )
        errors.push(err(`${path}.turn`, 'must be a positive integer', t['turn']));
      if (typeof t['input_tokens'] !== 'number')
        errors.push(
          err(`${path}.input_tokens`, 'must be a number', t['input_tokens'])
        );
      if (typeof t['output_tokens'] !== 'number')
        errors.push(
          err(`${path}.output_tokens`, 'must be a number', t['output_tokens'])
        );
      if (!isString(t['t']))
        errors.push(err(`${path}.t`, 'must be a string', t['t']));
      const modelCalls = t['model_calls'];
      if (
        modelCalls !== undefined &&
        modelCalls !== null &&
        typeof modelCalls !== 'number'
      )
        errors.push(
          err(
            `${path}.model_calls`,
            'must be a number or null if present',
            modelCalls
          )
        );
    }
  }
}

/**
 * Lane / tool-grant check (backlog 7ed25125 D-AC1). A milestone that declares a
 * `lane` must declare the `tool_grant` its agent holds, the lane must be known,
 * and the grant must satisfy every requirement group of that lane. All three
 * failures carry a stable `code` so callers can branch on the typed error.
 */
function validateLaneGrant(
  slug: string,
  m: Record<string, unknown>,
  errors: ValidationError[]
): void {
  const lane = m['lane'];
  const grant = m['tool_grant'];
  if (grant !== undefined && (!Array.isArray(grant) || !grant.every(isString))) {
    errors.push({ ...err(`milestones.${slug}.tool_grant`, 'must be an array of strings', grant), code: 'invalid_tool_grant' });
    return;
  }
  if (lane === undefined || lane === null) return;
  if (!isString(lane) || lane.trim() === '') {
    errors.push({ ...err(`milestones.${slug}.lane`, 'must be a non-empty string', lane), code: 'invalid_lane' });
    return;
  }
  const groups = unsatisfiedLaneGroups(lane, (grant as string[] | undefined) ?? []);
  if (groups === null) {
    errors.push({
      ...err(`milestones.${slug}.lane`, `unknown lane "${lane}" (known: ${LANE_NAMES.join(', ')})`, lane),
      code: 'unknown_lane',
    });
    return;
  }
  if (grant === undefined) {
    errors.push({
      ...err(`milestones.${slug}.tool_grant`, `lane "${lane}" is declared but no tool_grant is — the grant cannot be proven to satisfy the lane`),
      code: 'lane_tool_grant_missing',
    });
    return;
  }
  if (groups.length > 0) {
    const need = groups.map((g) => g.join(' | ')).join('; ');
    errors.push({
      ...err(`milestones.${slug}.tool_grant`, `tool grant cannot satisfy lane "${lane}": missing one of [${need}]`, grant),
      code: 'lane_tool_grant_unsatisfied',
    });
  }
}

export function validateDagJson(dag: unknown): ValidationResult {
  const errors: ValidationError[] = [];
  if (!isObject(dag))
    return { valid: false, errors: [err('', 'root must be an object')] };

  // A plan-state-machine plan (or any other non-DAG document) is not judged
  // field by field: one error says what the file is.
  if (isPlanStateMachineDag(dag))
    return { valid: false, errors: [err('', describeNonDispatchDag(dag) as string)] };
  const shapeProblem = describeNonDispatchDag(dag);
  if (shapeProblem !== null && !isObject(dag['milestones']))
    errors.push(err('', shapeProblem));

  for (const field of ['description', 'problem', 'approach', 'executor']) {
    const v = dag[field];
    if (!isString(v) || (v as string).trim() === '')
      errors.push(err(field, `required string field missing/empty`, v));
  }
  if (typeof dag['schema_version'] !== 'number')
    errors.push(
      err('schema_version', 'must be a number', dag['schema_version'])
    );
  const pk = dag['plan_kind'];
  if (pk !== 'brownfield' && pk !== 'greenfield')
    errors.push(err('plan_kind', `must be "brownfield" or "greenfield"`, pk));
  if (!Array.isArray(dag['phases']))
    errors.push(err('phases', 'must be an array', dag['phases']));
  else if ((dag['phases'] as unknown[]).length === 0)
    errors.push(err('phases', 'must have at least one entry'));
  const term = dag['terminal'];
  if (!isString(term) && !Array.isArray(term))
    errors.push(err('terminal', 'must be a string or array', term));
  if (!Array.isArray(dag['dispatch_log'])) {
    errors.push(err('dispatch_log', 'must be an array', dag['dispatch_log']));
  } else {
    validateDispatchLogTurns(dag['dispatch_log'] as unknown[], errors);
  }
  if (!isObject(dag['optimization']))
    errors.push(err('optimization', 'must be an object', dag['optimization']));
  if (!isObject(dag['providers']))
    errors.push(err('providers', 'must be an object', dag['providers']));
  if (!isObject(dag['effort_max_tokens']))
    errors.push(
      err('effort_max_tokens', 'must be an object', dag['effort_max_tokens'])
    );

  const milestonesRaw = dag['milestones'];
  if (!isObject(milestonesRaw)) {
    errors.push(err('milestones', 'must be an object', milestonesRaw));
  } else {
    const milestoneKeys = Object.keys(milestonesRaw);
    if (milestoneKeys.length === 0)
      errors.push(err('milestones', 'must have at least one entry'));
    const validSlugs = new Set(milestoneKeys);

    for (const slug of milestoneKeys) {
      const m = milestonesRaw[slug];
      if (!isObject(m)) {
        errors.push(err(`milestones.${slug}`, 'must be an object', m));
        continue;
      }
      if (
        !isString(m['description']) ||
        (m['description'] as string).trim() === ''
      )
        errors.push(
          err(
            `milestones.${slug}.description`,
            'required string',
            m['description']
          )
        );
      if (!Array.isArray(m['depends_on']))
        errors.push(
          err(
            `milestones.${slug}.depends_on`,
            'must be an array',
            m['depends_on']
          )
        );
      else
        for (const dep of m['depends_on'] as unknown[]) {
          if (!isString(dep))
            errors.push(
              err(`milestones.${slug}.depends_on[]`, 'must be a string', dep)
            );
          else if (!validSlugs.has(dep))
            errors.push(
              err(`milestones.${slug}.depends_on`, `unknown milestone "${dep}"`)
            );
        }
      const phase = m['phase'];
      if (!isString(phase) || phase.trim() === '')
        errors.push(err(`milestones.${slug}.phase`, 'required string', phase));
      if (
        !isString(m['authored_by']) ||
        (m['authored_by'] as string).trim() === ''
      )
        errors.push(
          err(
            `milestones.${slug}.authored_by`,
            'required string',
            m['authored_by']
          )
        );
      const model = m['model'];
      if (
        model !== null &&
        model !== undefined &&
        !['Haiku', 'Sonnet', 'Opus'].includes(model as string)
      )
        errors.push(
          err(`milestones.${slug}.model`, 'invalid model tier', model)
        );
      const effort = m['effort'];
      if (
        effort !== null &&
        effort !== undefined &&
        !['low', 'medium', 'high', 'xhigh', 'max'].includes(effort as string)
      )
        errors.push(
          err(`milestones.${slug}.effort`, 'invalid effort tier', effort)
        );
      if (m['two_stage'] !== undefined && typeof m['two_stage'] !== 'boolean')
        errors.push(
          err(
            `milestones.${slug}.two_stage`,
            'must be a boolean',
            m['two_stage']
          )
        );
      if (!Array.isArray(m['read_only']))
        errors.push(
          err(
            `milestones.${slug}.read_only`,
            'must be an array',
            m['read_only']
          )
        );
      validateLaneGrant(slug, m, errors);
    }

    const cycle = detectCycle(
      milestonesRaw as Record<string, { depends_on: string[] }>
    );
    if (cycle)
      for (const { slug } of cycle)
        errors.push(err(`milestones.${slug}`, 'dependency cycle detected'));

    if (isString(term) && !validSlugs.has(term))
      errors.push(err('terminal', `unknown milestone "${term}"`));
    else if (Array.isArray(term))
      for (const t of term)
        if (!validSlugs.has(t as string))
          errors.push(err('terminal[]', `unknown milestone "${t}"`));

    const opsRaw = dag['operations'];
    const allOpIds = new Set<string>();
    if (!Array.isArray(opsRaw) && !isObject(opsRaw))
      errors.push(err('operations', 'must be an array or object', opsRaw));
    else {
      const opsArray: unknown[] = Array.isArray(opsRaw)
        ? opsRaw
        : Object.values(opsRaw as Record<string, unknown>);
      for (const op of opsArray) {
        if (!isObject(op)) {
          errors.push(err('operations[]', 'must be an object', op));
          continue;
        }
        const opId = op['id'];
        if (!isString(opId)) {
          errors.push(err('operations[?]', 'missing/invalid id', opId));
          continue;
        }
        const id = opId as string;
        allOpIds.add(id);
        const mr = op['milestone'];
        if (!isString(mr))
          errors.push(
            err(`operations[${id}].milestone`, 'required string', mr)
          );
        else if (!validSlugs.has(mr))
          errors.push(
            err(`operations[${id}].milestone`, `unknown milestone "${mr}"`)
          );
        const type = op['type'];
        if (isString(type) && !VALID_OPERATION_TYPES.has(type))
          errors.push(err(`operations[${id}].type`, `invalid type`, type));
        const shape = op['shape'];
        if (isObject(shape)) {
          const kind = shape['kind'];
          if (
            kind !== null &&
            kind !== undefined &&
            isString(kind) &&
            !VALID_SHAPE_KINDS.has(kind)
          )
            errors.push(
              err(`operations[${id}].shape.kind`, `invalid shape kind`, kind)
            );
          const ops = shape['ops'];
          if (Array.isArray(ops) && isString(kind))
            for (let i = 0; i < (ops as unknown[]).length; i++) {
              const sop = (ops as unknown[])[i];
              if (!isObject(sop)) continue;
              const opType = sop['op'];
              if (
                isString(opType) &&
                !isValidOpForKind(kind, opType as ShapeOpType)
              )
                errors.push(
                  err(
                    `operations[${id}].shape.ops[${i}]`,
                    `op "${opType}" not valid for kind "${kind}"`
                  )
                );
            }
        }
        if (!Array.isArray(op['depends_on']))
          errors.push(
            err(
              `operations[${id}].depends_on`,
              'must be an array',
              op['depends_on']
            )
          );
      }
      for (const op of opsArray) {
        if (!isObject(op)) continue;
        const opId = op['id'];
        if (!isString(opId)) continue;
        const deps = op['depends_on'];
        if (!Array.isArray(deps)) continue;
        for (const dep of deps as unknown[])
          if (isString(dep) && !allOpIds.has(dep))
            errors.push(
              err(
                `operations[${opId}].depends_on`,
                `unknown operation "${dep}"`
              )
            );
      }
    }
  }
  return { valid: errors.length === 0, errors };
}

export function validateSnapshot(snapshot: unknown): ValidationResult {
  const errors: ValidationError[] = [];
  if (!isObject(snapshot))
    return { valid: false, errors: [err('', 'root must be an object')] };
  for (const field of ['snapshot_at', 'description'])
    if (!isString(snapshot[field]))
      errors.push(err(field, 'required string field missing', snapshot[field]));
  if (!isString(snapshot['plan']))
    errors.push(err('plan', 'required string', snapshot['plan']));
  const milestonesRaw = snapshot['milestones'];
  if (!isObject(milestonesRaw))
    errors.push(err('milestones', 'must be an object', milestonesRaw));
  else {
    const milestoneKeys = Object.keys(milestonesRaw);
    const validSlugs = new Set(milestoneKeys);
    for (const slug of milestoneKeys) {
      const m = milestonesRaw[slug];
      if (!isObject(m)) {
        errors.push(err(`milestones.${slug}`, 'must be an object', m));
        continue;
      }
      const eligible = m['eligible'],
        pending = m['pending'];
      if (eligible === true && pending !== null && pending !== undefined)
        errors.push(
          err(
            `milestones.${slug}`,
            'D-07 violation: eligible=true but pending not null'
          )
        );
      if (typeof eligible !== 'boolean')
        errors.push(
          err(`milestones.${slug}.eligible`, 'must be boolean', eligible)
        );
      const status = m['status'];
      if (
        !isString(status) ||
        !VALID_MILESTONE_STATUSES.has(status as MilestoneStatus)
      )
        errors.push(err(`milestones.${slug}.status`, 'invalid status', status));
      // DEBT-DISPATCH-013: a complete milestone must never read eligible=true —
      // completion is a terminal state, not "still needs work". Promotes the
      // client-side-only BUG-DISPATCH-008 workaround into the spec invariant.
      if (eligible === true && status === 'complete')
        errors.push(
          err(
            `milestones.${slug}`,
            'D-07 violation: eligible=true but status is complete'
          )
        );
      const wave = m['wave'];
      if (typeof wave !== 'number' || !Number.isInteger(wave) || wave < 0)
        errors.push(
          err(`milestones.${slug}.wave`, 'must be non-negative integer', wave)
        );
      const ki = m['ki_estimate'];
      if (ki !== null && ki !== undefined && typeof ki !== 'number')
        errors.push(
          err(`milestones.${slug}.ki_estimate`, 'must be number|null', ki)
        );
      for (const f of ['tokens_estimated', 'tokens_actual']) {
        const v = m[f];
        if (v !== null && v !== undefined && typeof v !== 'number')
          errors.push(err(`milestones.${slug}.${f}`, 'must be number|null', v));
      }
      if (!Array.isArray(m['artifacts']))
        errors.push(
          err(
            `milestones.${slug}.artifacts`,
            'must be an array',
            m['artifacts']
          )
        );
      if (typeof m['si_bytes'] !== 'number')
        errors.push(
          err(`milestones.${slug}.si_bytes`, 'must be a number', m['si_bytes'])
        );
    }
    const opsRaw = snapshot['operations'];
    if (!Array.isArray(opsRaw))
      errors.push(err('operations', 'must be an array', opsRaw));
    else
      for (const op of opsRaw as unknown[]) {
        if (!isObject(op)) continue;
        const opId = isString(op['id']) ? op['id'] : '?';
        const opMilestone = op['milestone'];
        if (isString(opMilestone) && !validSlugs.has(opMilestone))
          errors.push(
            err(
              `operations[${opId}].milestone`,
              `unknown milestone "${opMilestone}"`
            )
          );
        const opStatus = op['status'];
        if (
          !isString(opStatus) ||
          !VALID_OPERATION_STATUSES.has(opStatus as OperationStatus)
        )
          errors.push(
            err(
              `operations[${opId}].status`,
              'invalid operation status',
              opStatus
            )
          );
        if (!Array.isArray(op['dispatch_ids']))
          errors.push(
            err(
              `operations[${opId}].dispatch_ids`,
              'must be an array',
              op['dispatch_ids']
            )
          );
        if (typeof op['attempt_count'] !== 'number')
          errors.push(
            err(
              `operations[${opId}].attempt_count`,
              'must be a number',
              op['attempt_count']
            )
          );
        if (!Array.isArray(op['blast_radius']))
          errors.push(
            err(
              `operations[${opId}].blast_radius`,
              'must be an array',
              op['blast_radius']
            )
          );
      }
    const oqs = snapshot['open_questions'];
    if (!Array.isArray(oqs))
      errors.push(err('open_questions', 'must be an array', oqs));
    else
      for (const oq of oqs as unknown[]) {
        if (!isObject(oq)) continue;
        const blocking = oq['blocking'];
        if (!isString(blocking) || !validSlugs.has(blocking))
          errors.push(
            err('open_questions', `unknown blocking milestone "${blocking}"`)
          );
        if (typeof oq['surfaced'] !== 'boolean')
          errors.push(
            err(
              `open_questions[${oq['id']}]`,
              'surfaced must be boolean',
              oq['surfaced']
            )
          );
        if (typeof oq['answered'] !== 'boolean')
          errors.push(
            err(
              `open_questions[${oq['id']}]`,
              'answered must be boolean',
              oq['answered']
            )
          );
      }
    const units = snapshot['dispatch_units'];
    if (units !== undefined) {
      if (!Array.isArray(units))
        errors.push(
          err('dispatch_units', 'must be an array if present', units)
        );
      else
        for (const unit of units as unknown[]) {
          if (!isObject(unit)) continue;
          const fits = unit['fits_context_window'];
          if (typeof fits !== 'boolean')
            errors.push(
              err(
                `dispatch_units[${unit['id']}]`,
                'fits_context_window must be boolean',
                fits
              )
            );
          const ms = unit['milestones'];
          if (Array.isArray(ms))
            for (const m of ms)
              if (isString(m) && !validSlugs.has(m))
                errors.push(
                  err(
                    `dispatch_units[${unit['id']}].milestones`,
                    `unknown milestone "${m}"`
                  )
                );
        }
    }
    if (!isObject(snapshot['pairwise_overlap']))
      errors.push(
        err(
          'pairwise_overlap',
          'must be an object',
          snapshot['pairwise_overlap']
        )
      );
  }
  return { valid: errors.length === 0, errors };
}

export function assertValidDagJson(dag: unknown): asserts dag is DagJson {
  const r = validateDagJson(dag);
  if (!r.valid)
    throw new Error(
      `DagJson validation failed:\n${r.errors
        .map((e) => `  ${e.path}: ${e.message}`)
        .join('\n')}`
    );
}
export function assertValidSnapshot(s: unknown): asserts s is DagSnapshot {
  const r = validateSnapshot(s);
  if (!r.valid)
    throw new Error(
      `Snapshot validation failed:\n${r.errors
        .map((e) => `  ${e.path}: ${e.message}`)
        .join('\n')}`
    );
}
