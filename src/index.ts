/**
 * schema-budget-trim: shrink the schema shown to the model to a token
 * budget while keeping the enforced contract intact.
 *
 * The obvious trimmer sorts the schema by size, deletes descriptions
 * because descriptions are "just prose", and truncates long enums only as a
 * last resort. Both halves of that policy are backwards.
 *
 * Truncating an enum is the loud failure. The model picks a value outside
 * the shortened list, the validator rejects the call, an error appears
 * somewhere a human reads it. That is precisely why teams reach for
 * descriptions first: nothing visibly breaks.
 *
 * Nothing visibly breaks because nothing checks a description. For a model
 * the description is the type. It is routinely the only place a unit is
 * ever stated:
 *
 *   {
 *     "timeout": {
 *       "type": "integer",
 *       "minimum": 1,
 *       "maximum": 3600,
 *       "description": "How long to wait, in seconds."
 *     }
 *   }
 *
 * Delete that sentence and the schema still says integer, still says 1 to
 * 3600. The caller wanted five minutes. The model sends 5. The validator
 * accepts 5, because 5 is an integer between 1 and 3600. The tool waits
 * five seconds, returns early, and the agent reasons about an empty result
 * as though it were a fact about the world. No layer errors, no test fails,
 * and the trimmer's report says it saved 9 tokens.
 *
 * So this library classifies every annotation by whether removing it can
 * change the value the model produces, and it inverts the burden of proof
 * while doing it. Text is value-determining until proved otherwise, and the
 * proof has to point at something that survives in the projection: the
 * property name, an enforced keyword, or another annotation at the same
 * path. Unrecognised prose is kept.
 *
 * Then it checks its own work. Before returning, the projection is
 * re-resolved from scratch and compared against the enforced schema at
 * every instance path. If the model-visible contract is weaker anywhere,
 * in a constraint a validator checks or in a signal no validator checks,
 * nothing is returned at all.
 *
 * And when the budget cannot be reached that way, the call fails with a
 * message naming what would have had to go. A trimmer that always succeeds
 * is a trimmer that eventually ships a schema whose numbers have lost their
 * units.
 */

export {
  ANNOTATION_KEYWORDS,
  escapePointerSegment,
  resolveContract,
  resolveJsonPointer,
  verifyProjection,
} from './contract.js';
export type { ResolvedContract, ResolvedNode, VerifyOptions } from './contract.js';

export { anchorSignals, classifyAnnotation, classifySentence, examplesAddedSignals } from './classify.js';
export type { AnnotationVerdict, NodeContext, SentenceStatus, SentenceVerdict } from './classify.js';

export {
  DEFAULT_LEXICON,
  buildLexicon,
  nameWords,
  normalizeWhitespace,
  signalTokens,
  signalsFromExampleValue,
  signalsFromFormat,
  signalsFromName,
  signalsIn,
  splitSentences,
} from './signals.js';

export { estimateSchemaTokens, renderSchema, trimSchema } from './trim.js';

export { SchemaBudgetError } from './types.js';
export type {
  JsonSchema,
  JsonSchemaObject,
  KeptAnnotation,
  ProjectionViolation,
  SchemaBudgetErrorCode,
  SchemaTokenCounter,
  Signal,
  SignalKind,
  SignalRule,
  TrimMove,
  TrimMoveKind,
  TrimOptions,
  TrimResult,
  VerifyReport,
  ViolationKind,
  ViolationSeverity,
} from './types.js';

export { locateToolSchema, trimTool, trimTools } from './tools.js';
export type { LocatedToolSchema, ToolShape, ToolTrimOptions, TrimmedTool, TrimmedToolSet } from './tools.js';
