/**
 * The trimmer.
 *
 * Every edit it can make is one of four tiers, and it never reaches for a
 * later tier while an earlier one still has something to give:
 *
 *   A  Lossless rendering and structure. Compact JSON instead of indented
 *      JSON, `$comment` removal, dead `$defs`, single-use `$defs` inlined.
 *      Nothing a model could read changes.
 *
 *   B  Annotations proved recoverable. A sentence that restates `enum`, a
 *      title that restates the property name, an example whose shape is
 *      already pinned by `format`.
 *
 *   C  Individual recoverable sentences inside an annotation that also has
 *      sentences worth keeping.
 *
 *   D  Optional properties the caller explicitly listed. This is a
 *      capability change rather than a compression, so it is never chosen
 *      on the library's own initiative and it goes last.
 *
 * There is no tier that drops meaning. When the tiers run out and the
 * schema is still too large, the call fails with a message naming what
 * would have had to go and why it could not. That refusal is the product.
 * A trimmer that always succeeds is a trimmer that eventually ships a
 * schema whose numbers have lost their units.
 */

import { anchorSignals, classifyAnnotation, examplesAddedSignals } from './classify.js';
import type { NodeContext } from './classify.js';
import { escapePointerSegment, resolveContract, verifyProjection } from './contract.js';
import { buildLexicon, normalizeWhitespace, signalTokens, signalsFromExampleValue } from './signals.js';
import type {
  JsonSchema,
  JsonSchemaObject,
  KeptAnnotation,
  SchemaTokenCounter,
  SignalRule,
  TrimMove,
  TrimMoveKind,
  TrimOptions,
  TrimResult,
} from './types.js';
import { SchemaBudgetError } from './types.js';

/**
 * Render a schema the way it will be measured.
 *
 * Callers should ship `TrimResult.rendered` rather than calling this again,
 * because switching between indented and compact output is itself one of
 * the moves and re-rendering with the wrong indent can undo the trim.
 */
export function renderSchema(schema: JsonSchema, indent = 2): string {
  return indent > 0 ? JSON.stringify(schema, null, indent) : JSON.stringify(schema);
}

/**
 * A rough token estimate for rendered JSON.
 *
 * Exported for reports and capacity planning, and deliberately refused by
 * `trimSchema`. JSON tokenizes unevenly: punctuation runs are cheap, long
 * identifiers and non-ASCII enum values are not, and a schema that
 * estimates at 900 tokens can bill at 1400. A budget enforced with a guess
 * is not a budget.
 */
export const estimateSchemaTokens: SchemaTokenCounter = (rendered) => Math.ceil(rendered.length / 3.5);

const DIMENSIONAL_NAME =
  /(timeout|duration|interval|delay|ttl|expiry|expires|age|period|size|length|width|height|distance|weight|amount|price|cost|budget|limit|threshold|temperature|angle|offset|elapsed|window|lifetime|latency)/i;

interface Candidate {
  kind: TrimMoveKind;
  tier: number;
  pointer: string;
  why: string;
  /** Mutates the working document. Only called once, and only if chosen. */
  apply: (doc: JsonSchemaObject) => void;
  /** Set on the rendering move, which changes how the doc is printed. */
  switchesToCompact?: boolean;
}

interface CollectResult {
  candidates: Candidate[];
  kept: KeptAnnotation[];
}

function pointerSegments(pointer: string): string[] {
  return pointer
    .replace(/^#/, '')
    .split('/')
    .filter((segment) => segment.length > 0)
    .map((segment) => segment.replace(/~1/g, '/').replace(/~0/g, '~'));
}

function getAtPointer(root: unknown, pointer: string): unknown {
  let current: unknown = root;
  for (const segment of pointerSegments(pointer)) {
    if (current === null || typeof current !== 'object') return undefined;
    if (Array.isArray(current)) {
      const index = Number(segment);
      if (!Number.isInteger(index)) return undefined;
      current = current[index];
      continue;
    }
    current = (current as Record<string, unknown>)[segment];
  }
  return current;
}

function deleteAtPointer(root: unknown, pointer: string): void {
  const segments = pointerSegments(pointer);
  const last = segments.pop();
  if (last === undefined) return;
  const parent = getAtPointer(root, `#/${segments.map(escapePointerSegment).join('/')}`);
  if (parent === null || typeof parent !== 'object') return;
  if (Array.isArray(parent)) {
    const index = Number(last);
    if (Number.isInteger(index)) parent.splice(index, 1);
    return;
  }
  delete (parent as Record<string, unknown>)[last];
}

function setAtPointer(root: unknown, pointer: string, value: unknown): void {
  const segments = pointerSegments(pointer);
  const last = segments.pop();
  if (last === undefined) return;
  const parent = getAtPointer(root, `#/${segments.map(escapePointerSegment).join('/')}`);
  if (parent === null || typeof parent !== 'object') return;
  (parent as Record<string, unknown>)[last] = value;
}

function isSchemaObject(value: unknown): value is JsonSchemaObject {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

type NodeVisitor = (
  node: JsonSchemaObject,
  pointer: string,
  propertyName: string | undefined,
  requiredHere: boolean,
) => void;

const SINGLE_SUBSCHEMA: readonly string[] = [
  'items', 'additionalProperties', 'unevaluatedProperties', 'unevaluatedItems',
  'propertyNames', 'contains', 'not', 'if', 'then', 'else',
];
const SUBSCHEMA_ARRAY: readonly string[] = ['allOf', 'anyOf', 'oneOf', 'prefixItems'];
const SUBSCHEMA_MAP: readonly string[] = ['properties', 'patternProperties', 'dependentSchemas', '$defs', 'definitions'];

/**
 * Visit every schema object in the document, including the ones inside
 * `$defs`.
 *
 * References are not followed here. A definition is visited at the place it
 * is written, which means the classifier has no property name to lean on
 * inside a shared definition and therefore proves fewer annotations
 * recoverable there. That is the safe direction: the worst case is a
 * definition whose descriptions are all kept.
 */
function forEachSchemaNode(
  schema: unknown,
  pointer: string,
  propertyName: string | undefined,
  requiredHere: boolean,
  visit: NodeVisitor,
): void {
  if (!isSchemaObject(schema)) return;
  visit(schema, pointer, propertyName, requiredHere);

  const required = schema['required'];
  const requiredNames = new Set(
    Array.isArray(required) ? required.filter((name): name is string => typeof name === 'string') : [],
  );

  for (const keyword of SINGLE_SUBSCHEMA) {
    const value = schema[keyword];
    if (isSchemaObject(value)) forEachSchemaNode(value, `${pointer}/${keyword}`, undefined, false, visit);
  }
  for (const keyword of SUBSCHEMA_ARRAY) {
    const value = schema[keyword];
    if (!Array.isArray(value)) continue;
    value.forEach((entry, index) => {
      if (isSchemaObject(entry)) forEachSchemaNode(entry, `${pointer}/${keyword}/${index}`, undefined, false, visit);
    });
  }
  for (const keyword of SUBSCHEMA_MAP) {
    const value = schema[keyword];
    if (!isSchemaObject(value)) continue;
    for (const [name, sub] of Object.entries(value)) {
      if (!isSchemaObject(sub)) continue;
      forEachSchemaNode(
        sub,
        `${pointer}/${keyword}/${escapePointerSegment(name)}`,
        keyword === 'properties' ? name : undefined,
        keyword === 'properties' ? requiredNames.has(name) : false,
        visit,
      );
    }
  }
}

/** Every `$ref` string in the document, with the pointer it was found at. */
function collectRefs(schema: unknown, pointer: string, found: Map<string, string[]>): void {
  if (Array.isArray(schema)) {
    schema.forEach((entry, index) => collectRefs(entry, `${pointer}/${index}`, found));
    return;
  }
  if (!isSchemaObject(schema)) return;
  for (const [key, value] of Object.entries(schema)) {
    if (key === '$ref' && typeof value === 'string') {
      const sites = found.get(value) ?? [];
      sites.push(pointer);
      found.set(value, sites);
    } else {
      collectRefs(value, `${pointer}/${escapePointerSegment(key)}`, found);
    }
  }
}

function definitionsContainer(doc: JsonSchemaObject): { keyword: string; container: JsonSchemaObject } | undefined {
  for (const keyword of ['$defs', 'definitions']) {
    const value = doc[keyword];
    if (isSchemaObject(value)) return { keyword, container: value };
  }
  return undefined;
}

/** Definition names that take part in a reference cycle, so cannot inline. */
function cyclicDefinitions(keyword: string, container: JsonSchemaObject): Set<string> {
  const edges = new Map<string, Set<string>>();
  for (const [name, body] of Object.entries(container)) {
    const refs = new Map<string, string[]>();
    collectRefs(body, '#', refs);
    const targets = new Set<string>();
    for (const ref of refs.keys()) {
      const prefix = `#/${keyword}/`;
      if (ref.startsWith(prefix)) targets.add(ref.slice(prefix.length).split('/')[0] ?? '');
    }
    edges.set(name, targets);
  }
  const cyclic = new Set<string>();
  for (const start of edges.keys()) {
    const seen = new Set<string>();
    const queue = [...(edges.get(start) ?? [])];
    while (queue.length > 0) {
      const next = queue.shift();
      if (next === undefined || seen.has(next)) continue;
      seen.add(next);
      if (next === start) {
        cyclic.add(start);
        break;
      }
      for (const onward of edges.get(next) ?? []) queue.push(onward);
    }
  }
  return cyclic;
}

function collectCandidates(
  doc: JsonSchemaObject,
  lexicon: readonly SignalRule[],
  allowSentencePruning: boolean,
  compactAlready: boolean,
  indent: number,
): CollectResult {
  const candidates: Candidate[] = [];
  const kept: KeptAnnotation[] = [];

  if (!compactAlready && indent > 0) {
    candidates.push({
      kind: 'compact-rendering',
      tier: 0,
      pointer: '#',
      switchesToCompact: true,
      why:
        'compact JSON contains exactly the same schema as indented JSON, so removing the indentation ' +
        'removes tokens and nothing else',
      apply: () => undefined,
    });
  }

  forEachSchemaNode(doc, '#', undefined, false, (node, pointer, propertyName, requiredHere) => {
    const ctx: NodeContext = { node, propertyName, requiredHere, lexicon };
    const anchors = anchorSignals(ctx);

    if (typeof node['$comment'] === 'string') {
      candidates.push({
        kind: 'drop-comment',
        tier: 0,
        pointer: `${pointer}/$comment`,
        why:
          'the specification says "$comment" is for schema maintainers and not for consumers, so no ' +
          'reader of the projection is entitled to it',
        apply: (working) => deleteAtPointer(working, `${pointer}/$comment`),
      });
    }

    let survivingDescription = '';
    const description = node['description'];
    if (typeof description === 'string') {
      const verdict = classifyAnnotation(description, ctx, anchors);
      survivingDescription = verdict.fullyRemovable ? '' : verdict.pruned;
      if (verdict.fullyRemovable) {
        candidates.push({
          kind: 'drop-redundant-description',
          tier: 1,
          pointer: `${pointer}/description`,
          why: `every sentence is recoverable from the projection itself: ${verdict.sentences
            .map((sentence) => sentence.reason)
            .join('; ')}`,
          apply: (working) => deleteAtPointer(working, `${pointer}/description`),
        });
      } else {
        const removable = verdict.sentences.filter((sentence) => sentence.status !== 'semantic');
        const rewritten = verdict.pruned;
        if (allowSentencePruning && removable.length > 0 && rewritten.length > 0) {
          candidates.push({
            kind: 'prune-sentence',
            tier: 2,
            pointer: `${pointer}/description`,
            why: `${removable.length} sentence(s) removed, each with its own proof: ${removable
              .map((sentence) => sentence.reason)
              .join('; ')}`,
            apply: (working) => setAtPointer(working, `${pointer}/description`, rewritten),
          });
        }
        const semantic = verdict.sentences.filter((sentence) => sentence.status === 'semantic');
        const first = semantic[0];
        kept.push({
          pointer: `${pointer}/description`,
          keyword: 'description',
          chars: description.length,
          signals: [...verdict.survivingSignals].sort(),
          why: first?.reason ?? 'it was not proved recoverable',
        });
      }
    }

    const title = node['title'];
    if (typeof title === 'string') {
      const titleAnchors = new Set([...anchors, ...signalTokens(survivingDescription, lexicon)]);
      const verdict = classifyAnnotation(title, ctx, titleAnchors);
      if (verdict.fullyRemovable) {
        candidates.push({
          kind: 'drop-redundant-title',
          tier: 1,
          pointer: `${pointer}/title`,
          why: `the title adds nothing the projection does not already say: ${verdict.sentences
            .map((sentence) => sentence.reason)
            .join('; ')}`,
          apply: (working) => deleteAtPointer(working, `${pointer}/title`),
        });
      } else {
        kept.push({
          pointer: `${pointer}/title`,
          keyword: 'title',
          chars: title.length,
          signals: [...verdict.survivingSignals].sort(),
          why: verdict.sentences[0]?.reason ?? 'it was not proved recoverable',
        });
      }
    }

    if ('examples' in node) {
      const covered = new Set([
        ...anchors,
        ...signalTokens(survivingDescription, lexicon),
        ...(typeof title === 'string' ? signalTokens(title, lexicon) : []),
      ]);
      const added = examplesAddedSignals(node['examples'], covered);
      const rendered = JSON.stringify(node['examples']) ?? '';
      if (added.length === 0) {
        candidates.push({
          kind: 'drop-recoverable-examples',
          tier: 1,
          pointer: `${pointer}/examples`,
          why:
            'the shape these examples demonstrate is already stated by a keyword or a sentence that ' +
            'stays in the projection, so they are the second copy rather than the only one',
          apply: (working) => deleteAtPointer(working, `${pointer}/examples`),
        });
      } else {
        kept.push({
          pointer: `${pointer}/examples`,
          keyword: 'examples',
          chars: rendered.length,
          signals: added,
          why:
            `these examples are the only statement of ${added.join(', ')} at this path, so with them ` +
            `gone the model has to invent the shape`,
        });
      }
    }
  });

  const defs = definitionsContainer(doc);
  if (defs !== undefined) {
    const refs = new Map<string, string[]>();
    collectRefs(doc, '#', refs);
    const cyclic = cyclicDefinitions(defs.keyword, defs.container);
    for (const name of Object.keys(defs.container)) {
      const ref = `#/${defs.keyword}/${escapePointerSegment(name)}`;
      const sites = refs.get(ref) ?? [];
      const defPointer = `#/${defs.keyword}/${escapePointerSegment(name)}`;
      if (sites.length === 0) {
        candidates.push({
          kind: 'prune-unreferenced-def',
          tier: 0,
          pointer: defPointer,
          why:
            'nothing in the document references this definition, so no value can ever land in it and ' +
            'it constrains nothing',
          apply: (working) => {
            deleteAtPointer(working, defPointer);
            const container = getAtPointer(working, `#/${defs.keyword}`);
            if (isSchemaObject(container) && Object.keys(container).length === 0) {
              deleteAtPointer(working, `#/${defs.keyword}`);
            }
          },
        });
        continue;
      }
      const site = sites[0];
      if (sites.length !== 1 || site === undefined || cyclic.has(name)) continue;
      const referring = getAtPointer(doc, site);
      if (!isSchemaObject(referring) || Object.keys(referring).length !== 1) continue;
      const body = defs.container[name];
      if (!isSchemaObject(body)) continue;
      candidates.push({
        kind: 'inline-single-use-def',
        tier: 0,
        pointer: defPointer,
        why:
          'exactly one reference points here, so writing the definition at that one place says the ' +
          'same thing without the wrapper and the pointer',
        apply: (working) => {
          const copy = structuredClone(body);
          setAtPointer(working, site, copy);
          deleteAtPointer(working, defPointer);
          const container = getAtPointer(working, `#/${defs.keyword}`);
          if (isSchemaObject(container) && Object.keys(container).length === 0) {
            deleteAtPointer(working, `#/${defs.keyword}`);
          }
        },
      });
    }
  }

  return { candidates, kept };
}

function isRequiredSomewhere(
  contract: ReturnType<typeof resolveContract>,
  parentPath: string,
  name: string,
): boolean {
  const encoded = JSON.stringify(name);
  for (const [path, node] of contract.nodes) {
    if (path !== parentPath && !path.startsWith(`${parentPath}/allOf/`) && !path.startsWith(`${parentPath}/anyOf/`) && !path.startsWith(`${parentPath}/oneOf/`)) {
      continue;
    }
    for (const constraint of node.constraints) {
      if (constraint.startsWith('required=[') && constraint.includes(encoded)) return true;
    }
  }
  return false;
}

/** Instance path to the single document pointer that produces it. */
function mapInstancePaths(doc: JsonSchema): Map<string, string[]> {
  const map = new Map<string, string[]>();
  const visit = (node: unknown, instancePath: string, docPointer: string, refStack: string[]): void => {
    if (!isSchemaObject(node)) return;
    const sites = map.get(instancePath) ?? [];
    sites.push(docPointer);
    map.set(instancePath, sites);

    const ref = node['$ref'];
    if (typeof ref === 'string' && ref.startsWith('#') && !refStack.includes(ref)) {
      const target = getAtPointer(doc, ref);
      if (isSchemaObject(target)) visit(target, instancePath, ref, [...refStack, ref]);
    }
    for (const keyword of SINGLE_SUBSCHEMA) {
      const value = node[keyword];
      if (isSchemaObject(value)) {
        visit(value, `${instancePath}/${keyword}`, `${docPointer}/${keyword}`, refStack);
      }
    }
    for (const keyword of SUBSCHEMA_ARRAY) {
      const value = node[keyword];
      if (!Array.isArray(value)) continue;
      value.forEach((entry, index) => {
        visit(entry, `${instancePath}/${keyword}/${index}`, `${docPointer}/${keyword}/${index}`, refStack);
      });
    }
    for (const keyword of ['properties', 'patternProperties', 'dependentSchemas']) {
      const value = node[keyword];
      if (!isSchemaObject(value)) continue;
      for (const [name, sub] of Object.entries(value)) {
        const segment = escapePointerSegment(name);
        visit(sub, `${instancePath}/${keyword}/${segment}`, `${docPointer}/${keyword}/${segment}`, refStack);
      }
    }
  };
  visit(doc, '#', '#', []);
  return map;
}

/**
 * Check every requested property drop before any editing starts.
 *
 * Run once, against the untouched document, so a caller never gets a
 * partly trimmed schema back alongside a complaint about the third entry in
 * their list.
 */
function validateDropRequests(
  doc: JsonSchemaObject,
  requested: readonly string[],
  contract: ReturnType<typeof resolveContract>,
): void {
  const instancePaths = mapInstancePaths(doc);
  for (const path of requested) {
    const match = /^(.*)\/properties\/([^/]+)$/.exec(path);
    if (match === null) {
      throw new SchemaBudgetError(
        `"${path}" is not the instance path of a property. Entries in dropOptionalProperties must ` +
          `look like "#/properties/dryRun" or "#/properties/filter/properties/tag", because only a ` +
          `named property can be hidden from the model without changing what the validator enforces ` +
          `for everything else.`,
        'badConfig',
      );
    }
    const parentPath = match[1] === '' ? '#' : (match[1] as string);
    const name = (match[2] as string).replace(/~1/g, '/').replace(/~0/g, '~');
    if (!contract.nodes.has(path)) {
      throw new SchemaBudgetError(
        `dropOptionalProperties names "${path}", which does not exist in this schema. Removing a ` +
          `property that is not there would silently do nothing, so the whole call is refused rather ` +
          `than half applied. Check the path against the enforced schema.`,
        'badConfig',
      );
    }
    if (isRequiredSomewhere(contract, parentPath, name)) {
      throw new SchemaBudgetError(
        `dropOptionalProperties names "${path}", but "${name}" appears in a "required" array at ` +
          `${parentPath}. Hiding a required property guarantees a rejected call: the model cannot ` +
          `supply what it cannot see, and the validator will demand it anyway. Remove it from ` +
          `"required" first if it really is optional.`,
        'badConfig',
      );
    }
    // Uniqueness has to be checked from the document side. One instance path
    // always resolves to one place in the JSON, but a place in the JSON that
    // lives inside a shared definition serves several instance paths, and
    // deleting there would remove the property from all of them.
    const sites = new Set(instancePaths.get(path) ?? []);
    const site = [...sites][0];
    const servesOtherPaths = [...instancePaths.entries()].some(
      ([otherPath, otherSites]) => otherPath !== path && site !== undefined && otherSites.includes(site),
    );
    if (sites.size !== 1 || servesOtherPaths) {
      throw new SchemaBudgetError(
        `The property at "${path}" is reached through a shared definition, so there is no place to ` +
          `delete it that affects only this path. Removing it would also remove it everywhere else ` +
          `that definition is used. Give the definition its own copy first, or pick a different ` +
          `property.`,
        'badConfig',
      );
    }
  }
}

/**
 * Locate the approved drops in the document as it stands now.
 *
 * Recomputed on every pass rather than cached, because an earlier move can
 * inline a definition and move the property somewhere else in the JSON
 * while leaving it at the same instance path.
 */
function dropCandidates(doc: JsonSchemaObject, requested: readonly string[]): Candidate[] {
  const instancePaths = mapInstancePaths(doc);
  const moves: Candidate[] = [];
  for (const path of requested) {
    const sites = instancePaths.get(path) ?? [];
    const site = sites[0];
    if (sites.length !== 1 || site === undefined) continue;
    const name = path.slice(path.lastIndexOf('/') + 1).replace(/~1/g, '/').replace(/~0/g, '~');
    moves.push({
      kind: 'drop-optional-property',
      tier: 3,
      pointer: site,
      why:
        `the caller listed this path in dropOptionalProperties, accepting that the model can no ` +
        `longer use the "${name}" parameter at all`,
      apply: (working) => deleteAtPointer(working, site),
    });
  }
  return moves;
}

function collectWarnings(doc: JsonSchemaObject, lexicon: readonly SignalRule[], renderedLength: number): string[] {
  const warnings: string[] = [];
  forEachSchemaNode(doc, '#', undefined, false, (node, pointer, propertyName) => {
    const type = node['type'];
    const numeric = type === 'number' || type === 'integer';
    if (numeric && propertyName !== undefined && DIMENSIONAL_NAME.test(propertyName)) {
      const present = new Set<string>([
        ...signalTokens(typeof node['description'] === 'string' ? node['description'] : '', lexicon),
        ...signalTokens(typeof node['title'] === 'string' ? node['title'] : '', lexicon),
        ...signalTokens(propertyName.replace(/[_-]/g, ' '), lexicon),
        ...signalsFromExampleValue(node['examples']),
      ]);
      const dimensional = [...present].some(
        (token) => token.startsWith('unit:') || token.startsWith('scale:') || token.startsWith('currency:'),
      );
      if (!dimensional) {
        warnings.push(
          `${pointer} is a number called "${propertyName}" and nothing in the schema states its unit. ` +
            `Trimming did not cause that and cannot fix it: the model is already guessing, and every ` +
            `guess validates. State the unit in the property name or the description.`,
        );
      }
    }
    const values = node['enum'];
    if (Array.isArray(values) && renderedLength > 0) {
      const share = (JSON.stringify(values) ?? '').length / renderedLength;
      if (share > 0.25) {
        warnings.push(
          `${pointer} has an enum of ${values.length} values taking about ${Math.round(share * 100)} ` +
            `percent of the rendered schema. It is the dominant cost here and it cannot be shortened ` +
            `safely, because a shorter list is a different contract. If the budget is tight, this is ` +
            `the thing to change in the tool, not in the projection.`,
        );
      }
    }
  });
  return warnings;
}

function measure(counter: SchemaTokenCounter, rendered: string): number {
  const tokens = counter(rendered);
  if (typeof tokens !== 'number' || !Number.isFinite(tokens) || tokens < 0) {
    throw new SchemaBudgetError(
      `The counter returned ${String(tokens)} for a ${rendered.length} character rendering. Every ` +
        `comparison against a budget is false when one side is not a finite number, so the trimmer ` +
        `would stop with nothing removed and report a nonsense total. Fix the tokenizer, or wrap it ` +
        `so that a failure throws instead of returning a non-number.`,
      'badConfig',
    );
  }
  return tokens;
}

function validateOptions(options: TrimOptions): { indent: number; lexicon: readonly SignalRule[] } {
  if (!Number.isInteger(options.budget) || options.budget <= 0) {
    throw new SchemaBudgetError(
      `budget must be a positive whole number of tokens, and it was ${String(options.budget)}. A ` +
        `budget of zero or less has no projection that satisfies it, and a fractional budget cannot ` +
        `be compared against a token count without rounding somewhere the caller cannot see.`,
      'badConfig',
    );
  }
  if (typeof options.counter !== 'function') {
    throw new SchemaBudgetError(
      `counter is required and must be a function from a rendered schema to a token count. There is ` +
        `no default on purpose: a schema budget is only as trustworthy as the number it compares ` +
        `against, and a character count standing in for your provider's tokenizer turns "this fits" ` +
        `into a guess the provider disproves at request time.`,
      'badConfig',
    );
  }
  if (options.counter === estimateSchemaTokens) {
    throw new SchemaBudgetError(
      `estimateSchemaTokens is not accepted as a counter. It divides character length by a constant, ` +
        `which is roughly right for ASCII JSON and badly wrong for enums of non-ASCII values or long ` +
        `identifiers. Pass your provider's tokenizer, and keep the estimate for reports where being ` +
        `wrong is cheap.`,
      'badConfig',
    );
  }
  const indent = options.indent ?? 2;
  if (!Number.isInteger(indent) || indent < 0 || indent > 8) {
    throw new SchemaBudgetError(
      `indent must be a whole number between 0 and 8, and it was ${String(options.indent)}. It is the ` +
        `starting rendering, not a floor: compact output is available as a lossless move when the ` +
        `budget needs it.`,
      'badConfig',
    );
  }
  return { indent, lexicon: buildLexicon(options.lexicon) };
}

function unreachableMessage(
  tokens: number,
  budget: number,
  kept: readonly KeptAnnotation[],
  doc: JsonSchemaObject,
): string {
  const worst = [...kept].sort((left, right) => right.chars - left.chars).slice(0, 3);
  const lines = worst.map(
    (entry) =>
      `${entry.pointer} (${entry.chars} characters, carries ${
        entry.signals.length > 0 ? entry.signals.join(' and ') : 'meaning with no keyword equivalent'
      })`,
  );
  const optional = firstOptionalProperty(doc, kept);
  const suggestion =
    optional === undefined
      ? `split this tool into two tools with narrower parameter sets`
      : `list a parameter you can live without in dropOptionalProperties, for example "${optional}", ` +
        `which trades a capability for tokens on purpose`;
  return (
    `The schema does not fit in ${budget} tokens. Every safe move has been applied and the smallest ` +
    `projection this library will produce is ${tokens} tokens, which is ${tokens - budget} over. ` +
    `Reaching the budget from here would mean removing something the model needs${
      lines.length > 0 ? `, and the largest such items are ${lines.join(', ')}` : ''
    }. Those are not removable: an annotation that states a unit, a base, an index origin or a side ` +
    `effect is the only copy of that fact, and dropping it produces a call that passes validation and ` +
    `does the wrong thing, while shortening an enum shows the model fewer choices than the validator ` +
    `accepts. Raise the budget to at least ${tokens}, move a unit into the property name so the name ` +
    `carries it instead of the sentence, or ${suggestion}.`
  );
}

/**
 * Pick a property worth suggesting as a capability to give up.
 *
 * Properties whose annotations were kept are skipped, because suggesting
 * the one parameter the message just finished calling irreplaceable reads
 * as advice to do the unsafe thing.
 */
function firstOptionalProperty(doc: JsonSchemaObject, kept: readonly KeptAnnotation[]): string | undefined {
  const properties = doc['properties'];
  if (!isSchemaObject(properties)) return undefined;
  const required = doc['required'];
  const requiredNames = new Set(
    Array.isArray(required) ? required.filter((name): name is string => typeof name === 'string') : [],
  );
  let fallback: string | undefined;
  for (const name of Object.keys(properties)) {
    if (requiredNames.has(name)) continue;
    const pointer = `#/properties/${escapePointerSegment(name)}`;
    fallback ??= pointer;
    if (!kept.some((entry) => entry.pointer.startsWith(`${pointer}/`))) return pointer;
  }
  return fallback;
}

/**
 * Shrink a schema to a token budget, or refuse.
 *
 * The result is a projection: a schema safe to put in a prompt, whose
 * model-visible contract is not weaker than the enforced schema at any
 * path. The enforced schema is never modified and should keep being used
 * for validation.
 */
export function trimSchema(schema: JsonSchema, options: TrimOptions): TrimResult {
  const { indent, lexicon } = validateOptions(options);

  if (typeof schema === 'boolean') {
    throw new SchemaBudgetError(
      `The top level schema is the boolean ${String(schema)}, which either accepts everything or ` +
        `accepts nothing. There is nothing to trim and nothing useful to show a model, so this is ` +
        `almost certainly not the schema you meant to pass.`,
      'invalidSchema',
    );
  }
  if (!isSchemaObject(schema)) {
    throw new SchemaBudgetError(
      `The schema must be a JSON object or a boolean, and it was ${
        schema === null ? 'null' : typeof schema
      }. Parse the schema before passing it, and check that it is the schema itself rather than a ` +
        `tool definition that wraps one.`,
      'invalidSchema',
    );
  }

  const enforced = structuredClone(schema);
  // Resolving up front turns an unusable schema into an error before any
  // editing happens, so a caller never receives a half trimmed document.
  const contract = resolveContract(enforced, lexicon);

  const allowSentencePruning = options.allowSentencePruning ?? true;
  const doc = structuredClone(schema);
  let compact = indent === 0;
  let rendered = renderSchema(doc, compact ? 0 : indent);
  let tokens = measure(options.counter, rendered);
  const warnings = collectWarnings(doc, lexicon, rendered.length);
  const applied: TrimMove[] = [];
  const dropRequests = options.dropOptionalProperties ?? [];
  if (dropRequests.length > 0) validateDropRequests(doc, dropRequests, contract);

  let lastKept: KeptAnnotation[] = collectCandidates(doc, lexicon, allowSentencePruning, compact, indent).kept;

  while (tokens > options.budget) {
    const collected = collectCandidates(doc, lexicon, allowSentencePruning, compact, indent);
    lastKept = collected.kept;
    const pool = [...collected.candidates, ...dropCandidates(doc, dropRequests)];

    // Tiers are tried in order and a tier is only abandoned when nothing in
    // it actually shortens the rendering. A move that saves nothing must not
    // block a later tier, and it must not be applied either: an edit with no
    // benefit is pure loss.
    let best: Candidate | undefined;
    let bestSaving = 0;
    for (const tier of [...new Set(pool.map((candidate) => candidate.tier))].sort((a, b) => a - b)) {
      for (const candidate of pool.filter((entry) => entry.tier === tier)) {
        const trial = structuredClone(doc);
        candidate.apply(trial);
        const trialRendered = renderSchema(trial, candidate.switchesToCompact === true ? 0 : compact ? 0 : indent);
        const saving = rendered.length - trialRendered.length;
        if (saving > bestSaving) {
          bestSaving = saving;
          best = candidate;
        }
      }
      if (best !== undefined) break;
    }

    if (best === undefined) {
      throw new SchemaBudgetError(unreachableMessage(tokens, options.budget, lastKept, doc), 'budgetUnreachable');
    }

    best.apply(doc);
    if (best.switchesToCompact === true) compact = true;
    const nextRendered = renderSchema(doc, compact ? 0 : indent);
    applied.push({
      kind: best.kind,
      pointer: best.pointer,
      savedChars: rendered.length - nextRendered.length,
      why: best.why,
    });
    rendered = nextRendered;
    tokens = measure(options.counter, rendered);
  }

  // The same gate a caller would run on a hand written projection, run on
  // this library's own output. Every path above is meant to preserve the
  // contract, so a failure here is a bug in this file and is far better
  // found in a test than as a tool call that quietly does the wrong thing.
  const report = verifyProjection(enforced, doc, {
    lexicon: options.lexicon,
    allowMissing: dropRequests,
  });
  if (!report.ok) {
    const fatal = report.violations.filter((violation) => violation.severity === 'weaker');
    throw new SchemaBudgetError(
      `The projection this library produced is weaker than the schema it was given, which is a bug ` +
        `in schema-budget-trim rather than a problem with your input. Nothing has been returned, ` +
        `because a weaker projection is exactly the failure this check exists to prevent. ` +
        `${fatal.map((violation) => violation.detail).join(' ')}`,
      'weakerProjection',
      fatal,
    );
  }

  return {
    schema: doc,
    rendered,
    tokens,
    budget: options.budget,
    applied,
    kept: lastKept,
    warnings,
  };
}
