/**
 * Shared vocabulary for schema-budget-trim.
 *
 * Two ideas carry the whole library and both live here as types.
 *
 * A CONSTRAINT is anything a validator checks. Losing one from the copy
 * shown to the model produces a loud failure: the model sends a value, the
 * validator rejects it, somebody sees an error.
 *
 * A SIGNAL is a piece of meaning that only ever appears in an annotation:
 * the unit of a number, the base of an encoded string, the fact that a
 * boolean is irreversible. No validator checks a signal, so losing one
 * produces a silent failure: the model sends a value that passes every
 * check and means something the caller never asked for.
 *
 * The library treats both as parts of one MODEL VISIBLE CONTRACT and
 * refuses to emit a projection that carries less of either than the
 * enforced schema does.
 */

/** JSON Schema allows a bare boolean anywhere a schema object is allowed. */
export type JsonSchema = boolean | JsonSchemaObject;

export interface JsonSchemaObject {
  [keyword: string]: unknown;
}

/**
 * The category of meaning a signal carries.
 *
 * The kind is not used for filtering: every kind is treated as
 * value-determining. It exists so error messages and reports can say why a
 * description was kept in words a reader recognises.
 */
export type SignalKind =
  | 'unit'
  | 'scale'
  | 'encoding'
  | 'time'
  | 'format'
  | 'indexing'
  | 'bound'
  | 'ordering'
  | 'sign'
  | 'currency'
  | 'reference'
  | 'default'
  | 'nullability'
  | 'lifecycle'
  | 'conditional'
  | 'effect';

/**
 * One entry in the signal lexicon.
 *
 * `token` is the canonical identity used for set comparison, so two
 * different spellings of the same idea ("secs" and "seconds") collapse to
 * one token and a rewrite that swaps the spelling is not treated as a loss.
 */
export interface SignalRule {
  token: string;
  kind: SignalKind;
  pattern: RegExp;
}

/** A signal found in some text, with the substring that produced it. */
export interface Signal {
  token: string;
  kind: SignalKind;
  evidence: string;
}

/**
 * Counts tokens for a rendered schema. Injected, so tests are exact and so
 * the budget is measured with the same tokenizer the provider will use.
 */
export type SchemaTokenCounter = (rendered: string) => number;

export type TrimMoveKind =
  | 'compact-rendering'
  | 'drop-comment'
  | 'prune-unreferenced-def'
  | 'inline-single-use-def'
  | 'drop-redundant-title'
  | 'drop-redundant-description'
  | 'drop-recoverable-examples'
  | 'prune-sentence'
  | 'drop-optional-property';

/** One edit that was applied to reach the budget. */
export interface TrimMove {
  kind: TrimMoveKind;
  /** RFC 6901 pointer into the schema document, not into an instance. */
  pointer: string;
  /** Rendered characters this move removed, measured when it was applied. */
  savedChars: number;
  /** A full sentence explaining why the move is safe. */
  why: string;
}

/** An annotation the trimmer refused to remove, and the reason. */
export interface KeptAnnotation {
  pointer: string;
  keyword: 'description' | 'title' | 'examples';
  chars: number;
  /** Canonical signal tokens this annotation is the carrier for. */
  signals: string[];
  why: string;
}

export type ViolationKind =
  | 'missing-node'
  | 'weakened-constraint'
  | 'lost-signal'
  | 'added-node'
  | 'added-constraint';

/**
 * `weaker` means the projection promises the model less than the validator
 * enforces, which is the failure this library exists to prevent. `divergent`
 * means the projection says something the enforced schema does not say,
 * which is a real problem but a loud one: the validator rejects the call.
 */
export type ViolationSeverity = 'weaker' | 'divergent';

export interface ProjectionViolation {
  kind: ViolationKind;
  severity: ViolationSeverity;
  /** Instance path, so it names where a value goes, not where JSON lives. */
  path: string;
  detail: string;
}

export interface VerifyReport {
  /** True when no violation has severity `weaker`. */
  ok: boolean;
  violations: ProjectionViolation[];
}

export interface TrimResult {
  /** The projection. Structurally a JSON Schema, safe to show a model. */
  schema: JsonSchema;
  /**
   * The exact string that was measured. Ship this rather than re-rendering,
   * because rendering choices (compact versus indented) are themselves one
   * of the moves and a re-render can cost more than the budget allows.
   */
  rendered: string;
  tokens: number;
  budget: number;
  applied: TrimMove[];
  kept: KeptAnnotation[];
  /** Problems in the input schema that trimming cannot create or fix. */
  warnings: string[];
}

export interface TrimOptions {
  /** Tokens the rendered schema may occupy. */
  budget: number;
  /**
   * REQUIRED. The tokenizer the provider will use.
   *
   * There is deliberately no default. A schema budget is only as
   * trustworthy as the number it compares against, and a character count
   * standing in for a tokenizer turns "this fits" into a guess that the
   * provider disproves at request time.
   */
  counter: SchemaTokenCounter;
  /**
   * Indent for the initial rendering. Compact rendering is available as a
   * lossless move, so this is the starting point and not a floor.
   */
  indent?: number;
  /**
   * Instance paths of optional properties the caller agrees to hide from
   * the model, in the form `#/properties/dryRun`.
   *
   * Removing a property is a capability change, not a compression: the
   * model can no longer use that parameter at all. It is never chosen
   * automatically, and a property listed in `required` is refused.
   */
  dropOptionalProperties?: string[];
  /** Extra domain terms appended to the default signal lexicon. */
  lexicon?: SignalRule[];
  /**
   * Allow removing individual sentences from a description. Sentence
   * removal is still gated on the per-sentence proof and on the signal
   * invariant, so this only widens which proofs may be used.
   */
  allowSentencePruning?: boolean;
}

export type SchemaBudgetErrorCode =
  | 'badConfig'
  | 'invalidSchema'
  | 'unresolvableRef'
  | 'budgetUnreachable'
  | 'weakerProjection';

export class SchemaBudgetError extends Error {
  constructor(
    message: string,
    readonly code: SchemaBudgetErrorCode,
    /** Present on `weakerProjection`, which should never reach a caller. */
    readonly violations?: ProjectionViolation[],
  ) {
    super(message);
    this.name = 'SchemaBudgetError';
  }
}
