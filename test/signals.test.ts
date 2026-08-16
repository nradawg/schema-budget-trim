import { describe, expect, it } from 'vitest';
import {
  anchorSignals,
  classifyAnnotation,
  classifySentence,
  examplesAddedSignals,
  nameWords,
  signalTokens,
  signalsFromExampleValue,
  signalsFromFormat,
  signalsFromName,
  signalsIn,
  splitSentences,
} from '../src/index.js';
import type { JsonSchemaObject, NodeContext } from '../src/index.js';
import { DEFAULT_LEXICON } from '../src/index.js';

function context(node: JsonSchemaObject, propertyName?: string, requiredHere = false): NodeContext {
  return { node, propertyName, requiredHere, lexicon: DEFAULT_LEXICON };
}

describe('signal extraction', () => {
  it('finds the unit that turns an integer into a duration', () => {
    expect(signalTokens('How long to wait, in seconds.')).toContain('unit:second');
  });

  it('separates milliseconds from seconds', () => {
    const tokens = signalTokens('Poll every 250 milliseconds.');
    expect(tokens).toContain('unit:millisecond');
    expect(tokens.has('unit:second')).toBe(false);
  });

  it('finds a timezone reference', () => {
    expect(signalTokens('Send at this hour, UTC.')).toContain('time:utc');
  });

  it('finds an index origin', () => {
    expect(signalTokens('The page number, 1-indexed.')).toContain('indexing:one-based');
    expect(signalTokens('Offset of the first row, zero-based.')).toContain('indexing:zero-based');
  });

  it('finds an irreversible side effect, which no validator can check', () => {
    expect(signalTokens('Deletes the bucket. This cannot be undone.')).toContain('effect:irreversible');
  });

  it('finds a stated default, which changes what the model omits', () => {
    expect(signalTokens('Defaults to 30 if not given.')).toContain('default:stated');
  });

  it('finds a cross-field condition', () => {
    expect(signalTokens('Required when mode is thorough.')).toContain('conditional:cross-field');
  });

  it('finds an encoding base', () => {
    expect(signalTokens('The digest, hex encoded.')).toContain('encoding:hex');
    expect(signalTokens('The payload, base64 encoded.')).toContain('encoding:base64');
  });

  it('reports the substring that produced each signal', () => {
    const found = signalsIn('Timeout in seconds.');
    expect(found.some((signal) => signal.token === 'unit:second' && signal.evidence === 'seconds')).toBe(true);
  });

  it('accepts extra domain terms through the lexicon', () => {
    const extra = [{ token: 'unit:furlong', kind: 'unit' as const, pattern: /\bfurlongs?\b/i }];
    expect(signalTokens('Distance in furlongs.', [...DEFAULT_LEXICON, ...extra])).toContain('unit:furlong');
  });
});

describe('signals outside prose', () => {
  it('reads a timestamp shape out of an example value', () => {
    expect(signalsFromExampleValue(['2026-01-02T03:04:05Z'])).toContain('format:date-time');
  });

  it('reads a uuid shape out of an example value', () => {
    expect(signalsFromExampleValue(['3f2504e0-4f89-11d3-9a0c-0305e82c3301'])).toContain('format:uuid');
  });

  it('maps the format keyword to the same tokens prose would produce', () => {
    expect(signalsFromFormat('date-time')).toContain('time:iso8601');
    expect(signalsFromFormat('uuid')).toContain('format:uuid');
  });

  it('splits identifiers in every common casing', () => {
    expect(nameWords('timeoutSeconds')).toEqual(['timeout', 'seconds']);
    expect(nameWords('timeout_seconds')).toEqual(['timeout', 'seconds']);
    expect(nameWords('HTTPTimeoutMs')).toEqual(['http', 'timeout', 'ms']);
  });

  it('finds a unit hiding in a property name', () => {
    expect(signalsFromName('retryDelayMs')).toContain('unit:millisecond');
  });

  it('does not split an abbreviation into two sentences', () => {
    expect(splitSentences('Any region. e.g. useast. Not global.')).toHaveLength(3);
    expect(splitSentences('Wait 1.5 hours.')).toEqual(['Wait 1.5 hours.']);
  });
});

describe('anchors', () => {
  it('treats an inclusive bound as already stated by minimum and maximum', () => {
    expect(anchorSignals(context({ type: 'integer', minimum: 1, maximum: 10 }))).toContain('bound:inclusive');
  });

  it('treats characters as already stated by maxLength', () => {
    expect(anchorSignals(context({ type: 'string', maxLength: 100 }))).toContain('unit:character');
  });

  it('takes the unit from the property name when the name carries one', () => {
    expect(anchorSignals(context({ type: 'integer' }, 'timeout_seconds'))).toContain('unit:second');
  });
});

describe('sentence classification', () => {
  it('keeps a unit that only the description states', () => {
    const ctx = context({ type: 'integer', minimum: 1, maximum: 3600 }, 'timeout');
    const verdict = classifySentence('How long to wait, in seconds.', ctx, anchorSignals(ctx));
    expect(verdict.status).toBe('semantic');
    expect(verdict.signals).toContain('unit:second');
    expect(verdict.reason).toContain('unit:second');
  });

  it('drops the same sentence when the property name already says it', () => {
    const ctx = context({ type: 'integer' }, 'timeout_seconds');
    const verdict = classifySentence('The timeout in seconds.', ctx, anchorSignals(ctx));
    expect(verdict.status).toBe('recoverable');
  });

  it('drops a sentence that lists exactly the enum', () => {
    const ctx = context({ type: 'string', enum: ['fast', 'thorough'] }, 'mode');
    expect(classifySentence('One of fast, thorough.', ctx, anchorSignals(ctx)).status).toBe('recoverable');
  });

  it('keeps a list that does not match the enum', () => {
    const ctx = context({ type: 'string', enum: ['fast', 'thorough', 'paranoid'] }, 'mode');
    expect(classifySentence('One of fast, thorough.', ctx, anchorSignals(ctx)).status).toBe('semantic');
  });

  it('drops a bound restatement whose numbers are enforced', () => {
    const ctx = context({ type: 'string', maxLength: 100 }, 'label');
    expect(classifySentence('Must be at most 100 characters.', ctx, anchorSignals(ctx)).status).toBe('recoverable');
  });

  it('keeps a bound restatement whose numbers are not enforced', () => {
    const ctx = context({ type: 'string', maxLength: 50 }, 'label');
    expect(classifySentence('Must be at most 100 characters.', ctx, anchorSignals(ctx)).status).toBe('semantic');
  });

  it('drops a bare type restatement', () => {
    const ctx = context({ type: 'string' }, 'label');
    expect(classifySentence('A string.', ctx, anchorSignals(ctx)).status).toBe('recoverable');
  });

  it('drops a title case echo of the property name', () => {
    const ctx = context({ type: 'string' }, 'jobId');
    expect(classifySentence('The job id.', ctx, anchorSignals(ctx)).status).toBe('recoverable');
  });

  it('drops a requiredness restatement only when it is true', () => {
    const present = context({ type: 'string' }, 'jobId', true);
    const absent = context({ type: 'string' }, 'jobId', false);
    expect(classifySentence('Required.', present, anchorSignals(present)).status).toBe('recoverable');
    expect(classifySentence('Required.', absent, anchorSignals(absent)).status).toBe('semantic');
  });

  it('treats a pointer to external documentation as decoration', () => {
    const ctx = context({ type: 'string' }, 'region');
    expect(classifySentence('See the documentation for details.', ctx, anchorSignals(ctx)).status).toBe('decorative');
  });

  it('keeps a sentence that names where the value comes from', () => {
    const ctx = context({ type: 'string' }, 'cursor');
    const verdict = classifySentence('Must match the cursor returned by the previous page.', ctx, anchorSignals(ctx));
    expect(verdict.status).toBe('semantic');
    expect(verdict.signals).toContain('reference:external');
  });

  it('keeps an ordinary sentence that no proof covers', () => {
    const ctx = context({ type: 'string' }, 'query');
    const verdict = classifySentence('Matching is case sensitive against the indexed body.', ctx, anchorSignals(ctx));
    expect(verdict.status).toBe('semantic');
    expect(verdict.reason).toContain('no proof');
  });

  it('refuses to drop a restatement that smuggles in a unit', () => {
    // Structurally this is an enum restatement, and a classifier that only
    // pattern matched the structure would remove it along with the fact that
    // the values are minutes rather than labels.
    const ctx = context({ type: 'string', enum: ['5', '15'] }, 'window');
    const verdict = classifySentence('One of 5, 15, in minutes.', ctx, anchorSignals(ctx));
    expect(verdict.status).toBe('semantic');
    expect(verdict.signals).toContain('unit:minute');
  });
});

describe('annotation classification', () => {
  it('splits a mixed description into what goes and what stays', () => {
    const ctx = context({ type: 'integer', minimum: 1, maximum: 3600 }, 'timeout');
    const verdict = classifyAnnotation(
      'How long to wait, in seconds. See the documentation for details.',
      ctx,
      anchorSignals(ctx),
    );
    expect(verdict.fullyRemovable).toBe(false);
    expect(verdict.pruned).toBe('How long to wait, in seconds.');
    expect(verdict.survivingSignals).toContain('unit:second');
  });

  it('reports a description as fully removable only when every sentence is', () => {
    const ctx = context({ type: 'string', enum: ['a', 'b'] }, 'mode');
    expect(classifyAnnotation('One of a, b. A string.', ctx, anchorSignals(ctx)).fullyRemovable).toBe(true);
    expect(classifyAnnotation('One of a, b. Case sensitive.', ctx, anchorSignals(ctx)).fullyRemovable).toBe(false);
  });

  it('keeps examples that are the only statement of a shape', () => {
    expect(examplesAddedSignals(['2026-01-02T03:04:05Z'], new Set())).toContain('format:date-time');
  });

  it('lets examples go once a keyword states the same shape', () => {
    const covered = signalsFromFormat('date-time');
    expect(examplesAddedSignals(['2026-01-02T03:04:05Z'], covered)).toEqual([]);
  });
});
