/**
 * Annotation classification: deciding, with a proof, whether removing a
 * piece of text can change the value the model produces.
 *
 * The naive trimmer has one rule: descriptions are prose, so drop them
 * first and truncate enums only if you have to. That ordering is exactly
 * backwards. Truncating an enum is the loud failure, because the model
 * picks a value outside the shown set and the validator rejects it, so
 * somebody sees an error and fixes the budget. Dropping a description is
 * the silent one, because the enforced schema never checked the sentence
 * in the first place.
 *
 * So the burden of proof is inverted here. Text is treated as
 * value-determining by default, and removal requires a positive proof that
 * the same information is recoverable from something that survives: the
 * property name, an enforced keyword, or another annotation at the same
 * node. Unrecognised prose is never assumed to be decoration.
 *
 * The proofs are deliberately narrow. Each one covers a phrasing that a
 * schema author writes when they are restating the machine-checked part of
 * the schema in English, which is the only case where the text is provably
 * free.
 */

import {
  isSubset,
  nameWords,
  normalizeWhitespace,
  signalTokens,
  signalsFromExampleValue,
  signalsFromFormat,
  signalsFromName,
  splitSentences,
} from './signals.js';
import type { JsonSchemaObject, SignalRule } from './types.js';

/**
 * Words that carry no information on their own. Kept short on purpose: a
 * generous stopword list produces false proofs of redundancy, and a false
 * proof is the failure mode this library exists to prevent.
 */
const STOPWORDS: ReadonlySet<string> = new Set([
  'a', 'an', 'the', 'of', 'for', 'to', 'in', 'is', 'are', 'be', 'this', 'that', 'it', 'its',
  'value', 'values', 'field', 'parameter', 'param', 'property', 'argument', 'arg', 'must',
  'should', 'may', 'can', 'will', 'and', 'or', 'as', 'with', 'on', 'at', 'by', 'use', 'used',
  'which', 'was', 'contains', 'containing', 'holds', 'here',
]);

const TYPE_WORDS: ReadonlySet<string> = new Set([
  'string', 'integer', 'number', 'boolean', 'bool', 'object', 'array', 'list', 'text', 'flag',
]);

const ENUM_FRAME_WORDS: ReadonlySet<string> = new Set([
  'one', 'either', 'following', 'allowed', 'possible', 'valid', 'choices', 'options', 'accepted',
  'supported', 'set',
]);

const BOUND_FRAME_WORDS: ReadonlySet<string> = new Set([
  'least', 'most', 'between', 'minimum', 'maximum', 'min', 'max', 'length', 'characters', 'chars',
  'items', 'elements', 'entries', 'no', 'more', 'fewer', 'greater', 'less', 'than', 'equal', 'up',
  'including', 'range', 'from', 'long', 'multiple', 'exceed', 'under', 'over', 'limited',
]);

const FORMAT_FRAME_WORDS: ReadonlySet<string> = new Set([
  'valid', 'formatted', 'format', 'encoded', 'representation', 'form', 'written', 'expressed',
  'given', 'measured', 'style',
]);

export type SentenceStatus = 'recoverable' | 'decorative' | 'semantic';

export interface SentenceVerdict {
  sentence: string;
  status: SentenceStatus;
  /** A full clause, used verbatim in reports and error messages. */
  reason: string;
  signals: string[];
}

export interface NodeContext {
  node: JsonSchemaObject;
  /** The key under `properties`, when this node is a named property. */
  propertyName?: string;
  /** Whether the parent lists this property in `required`. */
  requiredHere: boolean;
  lexicon: readonly SignalRule[];
}

/**
 * Signals that survive no matter what this library removes.
 *
 * The property name, `format`, `const`, `default` and the numeric bound
 * keywords are never touched, so anything they already say is safe to say
 * only once.
 */
export function anchorSignals(ctx: NodeContext): Set<string> {
  const tokens = new Set<string>();
  if (ctx.propertyName !== undefined) {
    for (const token of signalsFromName(ctx.propertyName, ctx.lexicon)) tokens.add(token);
  }
  const format = ctx.node['format'];
  if (typeof format === 'string') for (const token of signalsFromFormat(format)) tokens.add(token);
  if ('const' in ctx.node) {
    for (const token of signalsFromExampleValue(ctx.node['const'])) tokens.add(token);
  }
  if ('default' in ctx.node) {
    for (const token of signalsFromExampleValue(ctx.node['default'])) tokens.add(token);
  }
  // `minimum` and `maximum` are inclusive by definition, and the exclusive
  // pair is exclusive by definition, so a sentence that says so is only
  // repeating the keyword.
  if ('minimum' in ctx.node || 'maximum' in ctx.node) tokens.add('bound:inclusive');
  if ('exclusiveMinimum' in ctx.node || 'exclusiveMaximum' in ctx.node) tokens.add('bound:exclusive');
  // `minLength` and `maxLength` are counted in characters by definition, so
  // a sentence that says "characters" is naming the keyword's own unit.
  if ('minLength' in ctx.node || 'maxLength' in ctx.node) tokens.add('unit:character');
  const pattern = ctx.node['pattern'];
  if (typeof pattern === 'string') {
    if (/\[0-9a-fA-F\]|\[a-fA-F0-9\]/.test(pattern)) tokens.add('encoding:hex');
    if (/A-Za-z0-9\+\/|A-Za-z0-9_-/.test(pattern)) tokens.add('encoding:base64');
    if (/\\d\{4\}-\\d\{2\}-\\d\{2\}/.test(pattern)) tokens.add('format:date');
  }
  return tokens;
}

function words(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[`"']/g, ' ')
    .split(/[^a-z0-9]+/)
    .filter((word) => word.length > 0);
}

function contentWords(text: string, extraAllowed: ReadonlySet<string>): string[] {
  return words(text).filter((word) => !STOPWORDS.has(word) && !extraAllowed.has(word));
}

function hasDigit(text: string): boolean {
  return /\d/.test(text);
}

function literalsIn(text: string): string[] {
  const found: string[] = [];
  const pattern = /`([^`]+)`|"([^"]+)"|'([^']+)'/g;
  let match = pattern.exec(text);
  while (match !== null) {
    const literal = match[1] ?? match[2] ?? match[3];
    if (literal !== undefined) found.push(literal);
    match = pattern.exec(text);
  }
  return found;
}

function numbersIn(text: string): string[] {
  return text.match(/-?\d+(?:\.\d+)?/g) ?? [];
}

function enumValuesOf(node: JsonSchemaObject): string[] | null {
  const values = node['enum'];
  if (!Array.isArray(values) || values.length === 0) return null;
  const asStrings: string[] = [];
  for (const value of values) {
    if (value === null || typeof value === 'object') return null;
    asStrings.push(String(value));
  }
  return asStrings;
}

function numericConstraintsOf(node: JsonSchemaObject): Set<string> {
  const found = new Set<string>();
  for (const keyword of [
    'minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum', 'multipleOf',
    'minLength', 'maxLength', 'minItems', 'maxItems', 'minProperties', 'maxProperties',
    'minContains', 'maxContains',
  ]) {
    const value = node[keyword];
    if (typeof value === 'number') found.add(String(value));
  }
  return found;
}

/**
 * Decide what one sentence is worth.
 *
 * The signal guard runs first and outranks every structural proof. A
 * sentence that introduces a unit, a base, a timezone or a side effect that
 * nothing else at this node states is semantic even when it looks like a
 * textbook restatement of the enum.
 */
export function classifySentence(sentence: string, ctx: NodeContext, anchors: ReadonlySet<string>): SentenceVerdict {
  const normalized = normalizeWhitespace(sentence);
  const signals = signalTokens(normalized, ctx.lexicon);
  const signalList = [...signals].sort();

  if (!isSubset(signals, anchors)) {
    const introduced = signalList.filter((token) => !anchors.has(token));
    return {
      sentence: normalized,
      status: 'semantic',
      reason:
        `it is the only place this schema states ${introduced.join(', ')}, and no validator ` +
        `checks that, so removing it changes the value the model sends without changing whether ` +
        `the value is accepted`,
      signals: signalList,
    };
  }

  const nameParts = new Set(ctx.propertyName === undefined ? [] : nameWords(ctx.propertyName));
  const bare = normalized.replace(/[.!?]+$/, '');
  const digits = hasDigit(bare);
  const literals = literalsIn(bare);

  if (contentWords(bare, new Set()).length === 0 && !digits) {
    return { sentence: normalized, status: 'recoverable', reason: 'it carries no content words', signals: signalList };
  }

  if ('type' in ctx.node) {
    const typeOnly = contentWords(bare, new Set()).every((word) => TYPE_WORDS.has(word));
    if (typeOnly && !digits) {
      return {
        sentence: normalized,
        status: 'recoverable',
        reason: 'it restates the `type` keyword, which stays in the projection',
        signals: signalList,
      };
    }
  }

  if (nameParts.size > 0 && !digits && literals.length === 0) {
    const leftover = contentWords(bare, new Set()).filter((word) => !nameParts.has(word));
    if (leftover.length === 0) {
      return {
        sentence: normalized,
        status: 'recoverable',
        reason: `it restates the property name \`${ctx.propertyName ?? ''}\`, which stays in the projection`,
        signals: signalList,
      };
    }
  }

  const enumValues = enumValuesOf(ctx.node);
  if (enumValues !== null) {
    const candidates = literals.length > 0 ? literals : enumCandidatesFromProse(bare);
    if (candidates.length > 0 && sameValueSet(candidates, enumValues)) {
      const allowed = new Set([...ENUM_FRAME_WORDS, ...nameParts, ...enumValues.flatMap((value) => words(value))]);
      if (contentWords(bare, allowed).length === 0) {
        return {
          sentence: normalized,
          status: 'recoverable',
          reason: 'it lists exactly the values already in `enum`, which is never truncated',
          signals: signalList,
        };
      }
    }
  }

  const bounds = numericConstraintsOf(ctx.node);
  if (digits && bounds.size > 0) {
    const stated = numbersIn(bare);
    const allStatedAreEnforced = stated.length > 0 && stated.every((value) => bounds.has(String(Number(value))));
    const allowed = new Set([...BOUND_FRAME_WORDS, ...TYPE_WORDS, ...nameParts]);
    // The numbers are checked against the keywords above rather than treated
    // as words, so they are not leftover content here.
    const leftover = contentWords(bare, allowed).filter((word) => !/^\d+$/.test(word));
    if (allStatedAreEnforced && leftover.length === 0) {
      return {
        sentence: normalized,
        status: 'recoverable',
        reason: 'every number in it is already an enforced bound keyword on this node',
        signals: signalList,
      };
    }
  }

  const requirednessWords = contentWords(bare, new Set());
  if (requirednessWords.length > 0 && !digits) {
    const allRequired = requirednessWords.every((word) => word === 'required' || word === 'mandatory');
    const allOptional = requirednessWords.every((word) => word === 'optional');
    if (allRequired && ctx.requiredHere) {
      return {
        sentence: normalized,
        status: 'recoverable',
        reason: 'it restates membership in the parent `required` array',
        signals: signalList,
      };
    }
    if (allOptional && !ctx.requiredHere) {
      return {
        sentence: normalized,
        status: 'recoverable',
        reason: 'it restates absence from the parent `required` array',
        signals: signalList,
      };
    }
  }

  const format = ctx.node['format'];
  if (typeof format === 'string' && !digits) {
    const allowed = new Set([...FORMAT_FRAME_WORDS, ...TYPE_WORDS, ...nameParts, ...words(format)]);
    if (contentWords(bare, allowed).length === 0) {
      return {
        sentence: normalized,
        status: 'recoverable',
        reason: `it restates \`"format": "${format}"\`, which stays in the projection`,
        signals: signalList,
      };
    }
  }

  if (signals.size === 0 && !digits && literals.length === 0) {
    if (/\b(see|refer to|documented|documentation|docs|guide|reference page|more details|more information)\b/i.test(bare)) {
      return {
        sentence: normalized,
        status: 'decorative',
        reason: 'it points at documentation the model cannot open and states nothing about the value',
        signals: signalList,
      };
    }
    if (/^(for example|e\.?g\.?|example[s]?:)/i.test(bare)) {
      return {
        sentence: normalized,
        status: 'decorative',
        reason: 'it announces an example without giving a literal, a number or a convention',
        signals: signalList,
      };
    }
  }

  return {
    sentence: normalized,
    status: 'semantic',
    reason: 'no proof was found that its content is recoverable from anything else in the projection',
    signals: signalList,
  };
}

function enumCandidatesFromProse(text: string): string[] {
  const tail = /(?:one of|either|any of|values?:|options?:)\s*(.+)$/i.exec(text);
  const source = tail?.[1] ?? text;
  return source
    .split(/,|\bor\b|\band\b|\//i)
    .map((part) => part.trim().replace(/^[`"']|[`"'.]$/g, '').trim())
    .filter((part) => part.length > 0 && !/\s/.test(part));
}

function sameValueSet(candidates: readonly string[], enumValues: readonly string[]): boolean {
  const left = new Set(candidates.map((value) => value.toLowerCase()));
  const right = new Set(enumValues.map((value) => value.toLowerCase()));
  if (left.size !== right.size) return false;
  for (const value of left) if (!right.has(value)) return false;
  return true;
}

export interface AnnotationVerdict {
  /** Verdicts in source order, one per sentence. */
  sentences: SentenceVerdict[];
  /** True when every sentence is provably recoverable or decorative. */
  fullyRemovable: boolean;
  /** The text that would remain after removing the removable sentences. */
  pruned: string;
  /** Signals carried by the sentences that must stay. */
  survivingSignals: Set<string>;
}

export function classifyAnnotation(text: string, ctx: NodeContext, anchors: ReadonlySet<string>): AnnotationVerdict {
  const sentences = splitSentences(text).map((sentence) => classifySentence(sentence, ctx, anchors));
  const keepers = sentences.filter((verdict) => verdict.status === 'semantic');
  const survivingSignals = new Set<string>();
  for (const verdict of keepers) for (const token of verdict.signals) survivingSignals.add(token);
  return {
    sentences,
    fullyRemovable: sentences.length > 0 && keepers.length === 0,
    pruned: keepers.map((verdict) => verdict.sentence).join(' '),
    survivingSignals,
  };
}

/**
 * Signals a node's examples carry that nothing else at the node carries.
 *
 * On `{"type": "string"}` with no other annotation, the example
 * "2026-01-02T03:04:05Z" is the entire specification of the accepted shape,
 * so it is not droppable. Add `"format": "date-time"` and the same example
 * becomes recoverable.
 */
export function examplesAddedSignals(
  examples: unknown,
  covered: ReadonlySet<string>,
): string[] {
  const carried = signalsFromExampleValue(examples);
  const added: string[] = [];
  for (const token of carried) if (!covered.has(token)) added.push(token);
  return added.sort();
}
