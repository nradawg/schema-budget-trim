/**
 * The model-visible contract, and the invariant that guards it.
 *
 * A projection is safe when, at every place a value can land, the model can
 * see everything the validator will check and everything the tool will
 * assume. Those are two different sets and both have to survive:
 *
 *   CONSTRAINTS are what a validator checks. Shrinking an enum from forty
 *   values to twenty is the classic budget-driven edit and it fails loudly:
 *   the model picks the twenty-first, the validator rejects it, somebody
 *   notices. Loud is not the same as harmless, so it is still refused, but
 *   it is not the interesting case.
 *
 *   SIGNALS are what no validator checks. A unit, a base, an index origin,
 *   a timezone, the fact that a flag is irreversible. Losing one produces a
 *   request that passes every check and does the wrong thing.
 *
 * Both are collected here per INSTANCE PATH, meaning the path a value takes
 * through the document rather than the path the JSON happens to be stored
 * at. That distinction matters: inlining a `$ref` moves the JSON without
 * moving any value, so comparing raw document pointers would report a false
 * difference for an edit that changes nothing.
 */

import {
  buildLexicon,
  missingFrom,
  signalTokens,
  signalsFromExampleValue,
  signalsFromFormat,
  signalsFromName,
} from './signals.js';
import type {
  JsonSchema,
  JsonSchemaObject,
  ProjectionViolation,
  SignalRule,
  VerifyReport,
} from './types.js';
import { SchemaBudgetError } from './types.js';

/** Keywords whose whole purpose is to be read, and only by the model. */
export const ANNOTATION_KEYWORDS: ReadonlySet<string> = new Set([
  'description',
  'title',
  'examples',
  '$comment',
]);

/** Keywords that carry no constraint and no meaning worth comparing. */
const IGNORED_KEYWORDS: ReadonlySet<string> = new Set([
  '$schema',
  '$id',
  '$anchor',
  '$dynamicAnchor',
  '$vocabulary',
  '$defs',
  'definitions',
  '$ref',
]);

/** Keywords whose value is a single subschema. */
const SINGLE_SUBSCHEMA: readonly string[] = [
  'items',
  'additionalProperties',
  'unevaluatedProperties',
  'unevaluatedItems',
  'propertyNames',
  'contains',
  'not',
  'if',
  'then',
  'else',
];

/** Keywords whose value is an array of subschemas. */
const SUBSCHEMA_ARRAY: readonly string[] = ['allOf', 'anyOf', 'oneOf', 'prefixItems'];

/** Keywords whose value is an object mapping names to subschemas. */
const SUBSCHEMA_MAP: readonly string[] = ['properties', 'patternProperties', 'dependentSchemas'];

export interface ResolvedNode {
  path: string;
  constraints: Set<string>;
  signals: Set<string>;
}

export interface ResolvedContract {
  nodes: Map<string, ResolvedNode>;
}

export function escapePointerSegment(segment: string): string {
  return segment.replace(/~/g, '~0').replace(/\//g, '~1');
}

function unescapePointerSegment(segment: string): string {
  return segment.replace(/~1/g, '/').replace(/~0/g, '~');
}

/** Deep key sort, so two equal constraints never differ by key order. */
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value !== null && typeof value === 'object') {
    const source = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(source).sort()) sorted[key] = canonical(source[key]);
    return sorted;
  }
  return value;
}

/**
 * `enum` and `required` are sets written as arrays, so reordering them is
 * not a change. Nothing else is reordered: `prefixItems` order is meaning.
 */
function canonicalConstraint(keyword: string, value: unknown): string {
  if ((keyword === 'enum' || keyword === 'required') && Array.isArray(value)) {
    const members = value.map((member) => JSON.stringify(canonical(member)));
    members.sort();
    return `${keyword}=[${members.join(',')}]`;
  }
  return `${keyword}=${JSON.stringify(canonical(value))}`;
}

export function resolveJsonPointer(root: JsonSchema, ref: string): JsonSchema | undefined {
  if (ref === '#') return root;
  if (!ref.startsWith('#/')) return undefined;
  let current: unknown = root;
  for (const rawSegment of ref.slice(2).split('/')) {
    const segment = unescapePointerSegment(rawSegment);
    if (current === null || typeof current !== 'object') return undefined;
    if (Array.isArray(current)) {
      const index = Number(segment);
      if (!Number.isInteger(index) || index < 0 || index >= current.length) return undefined;
      current = current[index];
      continue;
    }
    const record = current as Record<string, unknown>;
    if (!(segment in record)) return undefined;
    current = record[segment];
  }
  if (typeof current === 'boolean') return current;
  if (current !== null && typeof current === 'object' && !Array.isArray(current)) {
    return current as JsonSchemaObject;
  }
  return undefined;
}

interface WalkContext {
  root: JsonSchema;
  lexicon: readonly SignalRule[];
  nodes: Map<string, ResolvedNode>;
  refStack: string[];
}

function nodeAt(context: WalkContext, path: string): ResolvedNode {
  const existing = context.nodes.get(path);
  if (existing !== undefined) return existing;
  const created: ResolvedNode = { path, constraints: new Set(), signals: new Set() };
  context.nodes.set(path, created);
  return created;
}

/**
 * Collect the constraints and signals reachable at one instance path.
 *
 * A `$ref` is followed in place rather than recorded as a location, so the
 * caller sees the constraints that actually apply to a value. Sibling
 * keywords alongside a `$ref` are applied on top, following 2020-12 rather
 * than draft-07, where they would be ignored.
 */
function walk(schema: JsonSchema, path: string, propertyName: string | undefined, context: WalkContext): void {
  const target = nodeAt(context, path);

  if (propertyName !== undefined) {
    for (const token of signalsFromName(propertyName, context.lexicon)) target.signals.add(token);
  }

  if (typeof schema === 'boolean') {
    target.constraints.add(`schema=${schema}`);
    return;
  }

  const ref = schema['$ref'];
  if (ref !== undefined) {
    if (typeof ref !== 'string') {
      throw new SchemaBudgetError(
        `The value of "$ref" at ${path} is not a string, so this document is not a JSON Schema and ` +
          `its constraints cannot be compared. Fix the schema before trimming it.`,
        'invalidSchema',
      );
    }
    if (!ref.startsWith('#')) {
      throw new SchemaBudgetError(
        `The reference "${ref}" at ${path} points outside this document. This library refuses to trim ` +
          `a schema it cannot fully resolve, because it cannot prove that the projection keeps every ` +
          `constraint the validator enforces. Bundle the external schema into "$defs" first, then trim.`,
        'unresolvableRef',
      );
    }
    if (context.refStack.includes(ref)) {
      // A recursive schema cannot be flattened, and it does not need to be:
      // recording the cycle as a constraint means the projection has to have
      // the same cycle in the same place.
      target.constraints.add(`recursion=${ref}`);
    } else {
      const resolved = resolveJsonPointer(context.root, ref);
      if (resolved === undefined) {
        throw new SchemaBudgetError(
          `The reference "${ref}" at ${path} does not resolve to a schema in this document. ` +
            `Trimming would have to guess what constraints apply there, and guessing is how a ` +
            `projection ends up weaker than the contract. Add the missing definition or remove the ` +
            `reference.`,
          'unresolvableRef',
        );
      }
      context.refStack.push(ref);
      walk(resolved, path, undefined, context);
      context.refStack.pop();
    }
  }

  const format = schema['format'];
  if (typeof format === 'string') {
    for (const token of signalsFromFormat(format)) target.signals.add(token);
  }
  for (const keyword of ['const', 'default', 'examples']) {
    if (keyword in schema) {
      for (const token of signalsFromExampleValue(schema[keyword])) target.signals.add(token);
    }
  }
  for (const keyword of ['description', 'title']) {
    const text = schema[keyword];
    if (typeof text === 'string') {
      for (const token of signalTokens(text, context.lexicon)) target.signals.add(token);
    }
  }

  for (const [keyword, value] of Object.entries(schema)) {
    if (ANNOTATION_KEYWORDS.has(keyword) || IGNORED_KEYWORDS.has(keyword)) continue;

    if (SINGLE_SUBSCHEMA.includes(keyword)) {
      if (typeof value === 'boolean') {
        target.constraints.add(canonicalConstraint(keyword, value));
        continue;
      }
      if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
        target.constraints.add(`${keyword}=<subschema>`);
        walk(value as JsonSchemaObject, `${path}/${keyword}`, undefined, context);
        continue;
      }
      target.constraints.add(canonicalConstraint(keyword, value));
      continue;
    }

    if (SUBSCHEMA_ARRAY.includes(keyword) && Array.isArray(value)) {
      target.constraints.add(`${keyword}.length=${value.length}`);
      value.forEach((entry, index) => {
        if (typeof entry === 'boolean' || (entry !== null && typeof entry === 'object' && !Array.isArray(entry))) {
          walk(entry as JsonSchema, `${path}/${keyword}/${index}`, undefined, context);
        }
      });
      continue;
    }

    if (SUBSCHEMA_MAP.includes(keyword) && value !== null && typeof value === 'object' && !Array.isArray(value)) {
      const entries = Object.entries(value as Record<string, unknown>);
      // The set of keys is deliberately not recorded as a constraint here.
      // Each named subschema becomes its own node, so a property that the
      // projection leaves out is already reported once, as a missing node at
      // its own path. Recording the key set as well would report the same
      // removal a second time at the parent, where the message could not say
      // which property went missing.
      for (const [name, sub] of entries) {
        if (typeof sub === 'boolean' || (sub !== null && typeof sub === 'object' && !Array.isArray(sub))) {
          walk(
            sub as JsonSchema,
            `${path}/${keyword}/${escapePointerSegment(name)}`,
            keyword === 'properties' ? name : undefined,
            context,
          );
        }
      }
      continue;
    }

    // Everything else, including keywords this library has never heard of.
    // An unknown keyword is assumed to be enforced by somebody, so it has to
    // survive byte for byte rather than be dropped as clutter.
    target.constraints.add(canonicalConstraint(keyword, value));
  }
}

export function resolveContract(schema: JsonSchema, lexicon?: readonly SignalRule[]): ResolvedContract {
  assertNoNestedIds(schema, '#');
  const nodes = new Map<string, ResolvedNode>();
  walk(schema, '#', undefined, { root: schema, lexicon: buildLexicon(lexicon), nodes, refStack: [] });
  return { nodes };
}

/** Values that are data, not schemas, so a `$id` inside one means nothing. */
const OPAQUE_VALUE_KEYWORDS: ReadonlySet<string> = new Set(['enum', 'const', 'default', 'examples']);

/**
 * Reject `$id` below the root.
 *
 * A nested `$id` re-bases every reference under it, so a pointer that looks
 * like it names one definition can name another. Rather than implement a
 * partial version of that rule and silently resolve the wrong subschema,
 * this refuses.
 */
function assertNoNestedIds(schema: JsonSchema, path: string): void {
  if (typeof schema !== 'object' || schema === null) return;
  for (const [keyword, value] of Object.entries(schema)) {
    if (value === null || typeof value !== 'object') continue;
    if (OPAQUE_VALUE_KEYWORDS.has(keyword)) continue;
    for (const [childKey, child] of Object.entries(value as Record<string, unknown>)) {
      if (child === null || typeof child !== 'object' || Array.isArray(child)) continue;
      const childRecord = child as Record<string, unknown>;
      const childPath = `${path}/${keyword}/${childKey}`;
      if ('$id' in childRecord) {
        throw new SchemaBudgetError(
          `The subschema at ${childPath} declares "$id", which re-bases every reference below it. ` +
            `This library resolves references against the document root only, so it would resolve ` +
            `some of them to the wrong subschema and could not prove the projection is complete. ` +
            `Bundle the schema into a single base identifier before trimming it.`,
          'unresolvableRef',
        );
      }
      assertNoNestedIds(childRecord as JsonSchemaObject, childPath);
    }
  }
}

export interface VerifyOptions {
  lexicon?: readonly SignalRule[];
  /**
   * Instance paths the caller has agreed to remove. A path listed here
   * covers itself and everything below it.
   */
  allowMissing?: readonly string[];
}

function isCoveredByAllowance(path: string, allowed: readonly string[]): boolean {
  return allowed.some((prefix) => path === prefix || path.startsWith(`${prefix}/`));
}

/**
 * Compare a projection against the schema that is actually enforced.
 *
 * This is the gate the trimmer runs on its own output, and it is exported
 * because a hand-written short schema deserves the same check. Nothing in
 * it trusts the trimmer: it re-resolves both documents from scratch and
 * compares the resulting contracts.
 */
export function verifyProjection(
  enforced: JsonSchema,
  projection: JsonSchema,
  options: VerifyOptions = {},
): VerifyReport {
  const lexicon = buildLexicon(options.lexicon);
  const allowed = options.allowMissing ?? [];
  const left = resolveContract(enforced, lexicon);
  const right = resolveContract(projection, lexicon);
  const violations: ProjectionViolation[] = [];

  for (const [path, enforcedNode] of left.nodes) {
    const projectedNode = right.nodes.get(path);
    if (projectedNode === undefined) {
      if (isCoveredByAllowance(path, allowed)) continue;
      violations.push({
        kind: 'missing-node',
        severity: 'weaker',
        path,
        detail:
          `The projection has nothing at ${path}, so the model cannot see this part of the contract ` +
          `at all. Either keep it or list it in dropOptionalProperties to say the capability loss ` +
          `is intended.`,
      });
      continue;
    }

    const lostConstraints = missingFrom(enforcedNode.constraints, projectedNode.constraints);
    if (lostConstraints.length > 0) {
      violations.push({
        kind: 'weakened-constraint',
        severity: 'weaker',
        path,
        detail:
          `The projection drops ${lostConstraints.join(', ')} at ${path}. The validator still ` +
          `enforces it, so the model is being shown a wider set of acceptable values than the tool ` +
          `will accept and its calls will be rejected.`,
      });
    }

    const lostSignals = missingFrom(enforcedNode.signals, projectedNode.signals);
    if (lostSignals.length > 0) {
      violations.push({
        kind: 'lost-signal',
        severity: 'weaker',
        path,
        detail:
          `The projection loses ${lostSignals.join(', ')} at ${path}. No validator checks that, so ` +
          `nothing will reject the resulting call: the model will send a value that is accepted and ` +
          `means something other than what the tool does with it.`,
      });
    }

    const addedConstraints = missingFrom(projectedNode.constraints, enforcedNode.constraints);
    if (addedConstraints.length > 0) {
      violations.push({
        kind: 'added-constraint',
        severity: 'divergent',
        path,
        detail:
          `The projection adds ${addedConstraints.join(', ')} at ${path}, which the enforced schema ` +
          `does not contain. That is not a weakening, but the model is being told about a rule ` +
          `nobody checks.`,
      });
    }
  }

  for (const path of right.nodes.keys()) {
    if (left.nodes.has(path)) continue;
    violations.push({
      kind: 'added-node',
      severity: 'divergent',
      path,
      detail:
        `The projection has a node at ${path} that the enforced schema does not define. The model ` +
        `may fill it in and the validator will reject the call.`,
    });
  }

  return { ok: violations.every((violation) => violation.severity !== 'weaker'), violations };
}
