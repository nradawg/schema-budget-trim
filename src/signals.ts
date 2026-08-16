/**
 * Signal extraction: finding the meaning in a schema that no validator
 * checks.
 *
 * The premise of every naive schema trimmer is that `description` is prose
 * and prose is decoration. For a model the description is part of the type.
 * It is routinely the only place a unit, a base, a timezone, an index
 * origin or a destructive side effect is ever stated, and none of those are
 * things a validator can check. Remove the sentence "Timeout in seconds"
 * and the schema still accepts `5`, the caller meant five minutes, the tool
 * waits for five seconds, and nothing errors at any layer.
 *
 * So this module reads annotations for signals: canonical tokens like
 * `unit:second` or `effect:irreversible`. The trimmer then holds a simple
 * invariant, checked on its own output: the set of signals visible at a
 * path in the projection must equal the set visible at that path in the
 * enforced schema.
 *
 * The lexicon is deliberately generous, because the two kinds of mistake
 * are not symmetric. A false positive means an annotation is kept and the
 * budget is harder to reach, which surfaces as a `budgetUnreachable` error
 * the caller can read and act on. A false negative means a unit silently
 * disappears from a live tool. Given the choice, this module over-detects.
 */

import type { Signal, SignalRule } from './types.js';

/**
 * The default lexicon.
 *
 * Patterns are intentionally loose at the edges. `\bmin(ute)?s?\b` also
 * matches a bare "min" used to abbreviate "minimum", which produces a
 * spurious `unit:minute` and keeps a sentence that could have been dropped.
 * That is the cheap direction of the error, so it stays.
 */
export const DEFAULT_LEXICON: readonly SignalRule[] = [
  // Time units. Every one of these is a case where the enforced schema is
  // `{"type": "integer"}` and the annotation is the entire specification.
  { token: 'unit:millisecond', kind: 'unit', pattern: /\bmilli ?sec(ond)?s?\b|\bmsecs?\b|\bms\b/i },
  { token: 'unit:microsecond', kind: 'unit', pattern: /\bmicro ?sec(ond)?s?\b|\b(?:us|µs)\b/i },
  { token: 'unit:nanosecond', kind: 'unit', pattern: /\bnano ?sec(ond)?s?\b|\bns\b/i },
  { token: 'unit:second', kind: 'unit', pattern: /\bsec(ond)?s?\b/i },
  { token: 'unit:minute', kind: 'unit', pattern: /\bmin(ute)?s?\b/i },
  { token: 'unit:hour', kind: 'unit', pattern: /\bhours?\b|\bhrs?\b/i },
  { token: 'unit:day', kind: 'unit', pattern: /\bdays?\b/i },
  { token: 'unit:week', kind: 'unit', pattern: /\bweeks?\b/i },
  { token: 'unit:month', kind: 'unit', pattern: /\bmonths?\b/i },
  { token: 'unit:year', kind: 'unit', pattern: /\byears?\b/i },

  // Size units.
  { token: 'unit:bit', kind: 'unit', pattern: /\bbits?\b/i },
  { token: 'unit:byte', kind: 'unit', pattern: /\bbytes?\b|\boctets?\b/i },
  { token: 'unit:kilobyte', kind: 'unit', pattern: /\bkilo ?bytes?\b|\bki?B\b/ },
  { token: 'unit:megabyte', kind: 'unit', pattern: /\bmega ?bytes?\b|\bMi?B\b/ },
  { token: 'unit:gigabyte', kind: 'unit', pattern: /\bgiga ?bytes?\b|\bGi?B\b/ },
  { token: 'unit:token', kind: 'unit', pattern: /\btokens?\b/i },
  { token: 'unit:character', kind: 'unit', pattern: /\bcharacters?\b|\bchars?\b|\bcode ?points?\b|\bgraphemes?\b/i },
  { token: 'unit:pixel', kind: 'unit', pattern: /\bpixels?\b|\bpx\b/i },

  // Physical units.
  { token: 'unit:degree', kind: 'unit', pattern: /\bdegrees?\b/i },
  { token: 'unit:radian', kind: 'unit', pattern: /\bradians?\b/i },
  { token: 'unit:celsius', kind: 'unit', pattern: /\bcelsius\b|\bcentigrade\b/i },
  { token: 'unit:fahrenheit', kind: 'unit', pattern: /\bfahrenheit\b/i },
  { token: 'unit:meter', kind: 'unit', pattern: /\bmet(er|re)s?\b|\bkilomet(er|re)s?\b|\bkm\b/i },
  { token: 'unit:mile', kind: 'unit', pattern: /\bmiles?\b/i },
  { token: 'unit:foot', kind: 'unit', pattern: /\bfeet\b|\bfoot\b|\binch(es)?\b/i },
  { token: 'unit:gram', kind: 'unit', pattern: /\bgrams?\b|\bkilograms?\b|\bkg\b/i },
  { token: 'unit:pound', kind: 'unit', pattern: /\bpounds?\b|\blbs?\b/i },

  // Scale. A number can have the right unit and the wrong magnitude.
  { token: 'scale:percent', kind: 'scale', pattern: /%|\bpercents?\b|\bpercentages?\b/i },
  { token: 'scale:basis-point', kind: 'scale', pattern: /\bbasis ?points?\b|\bbps\b/i },
  { token: 'scale:fraction', kind: 'scale', pattern: /\bfractions?\b|\bfractional\b|\bratio\b|\bbetween 0 and 1\b/i },
  { token: 'scale:minor-units', kind: 'scale', pattern: /\bminor units?\b|\bsmallest (currency )?units?\b|\bhundredths?\b|\bthousandths?\b/i },
  { token: 'scale:multiplier', kind: 'scale', pattern: /\bin units of\b|\bexpressed in\b|\bmeasured in\b|\bmultiplied by\b|\bscaled by\b|\bin multiples of\b/i },
  { token: 'scale:rate', kind: 'scale', pattern: /\bper second\b|\bper minute\b|\bper hour\b|\bper day\b|\bper request\b/i },

  // Currency.
  { token: 'currency:cent', kind: 'currency', pattern: /\bcents?\b/i },
  { token: 'currency:named', kind: 'currency', pattern: /\bUSD\b|\bEUR\b|\bGBP\b|\bJPY\b|\bdollars?\b|\beuros?\b|\bpounds sterling\b/i },

  // Encoding and base.
  { token: 'encoding:hex', kind: 'encoding', pattern: /\bhex(adecimal)?\b|\bbase ?16\b/i },
  { token: 'encoding:base64', kind: 'encoding', pattern: /\bbase ?64(url)?\b/i },
  { token: 'encoding:base58', kind: 'encoding', pattern: /\bbase ?58\b/i },
  { token: 'encoding:decimal', kind: 'encoding', pattern: /\bbase ?10\b|\bdecimal\b/i },
  { token: 'encoding:binary', kind: 'encoding', pattern: /\bbinary\b|\bbase ?2\b|\boctal\b/i },
  { token: 'encoding:url', kind: 'encoding', pattern: /\burl ?-? ?encoded\b|\bpercent ?-? ?encoded\b/i },
  { token: 'encoding:charset', kind: 'encoding', pattern: /\butf ?-? ?8\b|\butf ?-? ?16\b|\bascii\b|\blatin ?-? ?1\b/i },
  { token: 'encoding:endianness', kind: 'encoding', pattern: /\bbig ?-? ?endian\b|\blittle ?-? ?endian\b|\bnetwork byte order\b/i },
  { token: 'encoding:json-string', kind: 'encoding', pattern: /\bjson ?-? ?encoded\b|\bserialized (as )?json\b|\bstringified\b/i },

  // Time reference. "Send at 9" is not a specification.
  { token: 'time:utc', kind: 'time', pattern: /\bUTC\b|\bGMT\b|\bZulu\b/i },
  { token: 'time:local', kind: 'time', pattern: /\blocal time\b|\bwall clock\b|\bviewer'?s time ?zone\b/i },
  { token: 'time:zone', kind: 'time', pattern: /\btime ?zones?\b|\bIANA\b|\boffset from\b/i },
  { token: 'time:epoch', kind: 'time', pattern: /\bepoch\b|\bunix ?(time|timestamp)?\b/i },
  { token: 'time:iso8601', kind: 'time', pattern: /\bISO ?-? ?8601\b|\bRFC ?-? ?3339\b|\bRFC ?-? ?2822\b/i },

  // Shape conventions that a bare `type: string` cannot express.
  { token: 'format:uuid', kind: 'format', pattern: /\buuids?\b|\bguids?\b/i },
  { token: 'format:e164', kind: 'format', pattern: /\bE\.?164\b/i },
  { token: 'format:uri', kind: 'format', pattern: /\burls?\b|\buris?\b|\bhttps?:\/\//i },
  { token: 'format:path', kind: 'format', pattern: /\babsolute path\b|\brelative path\b|\bfile ?path\b|\bposix path\b/i },
  { token: 'format:semver', kind: 'format', pattern: /\bsemver\b|\bsemantic version(ing)?\b/i },
  { token: 'format:cron', kind: 'format', pattern: /\bcron\b/i },
  { token: 'format:mime', kind: 'format', pattern: /\bmime ?-? ?types?\b|\bmedia ?-? ?types?\b|\bcontent ?-? ?type\b/i },
  { token: 'format:ip', kind: 'format', pattern: /\bipv4\b|\bipv6\b|\bCIDR\b|\bip address(es)?\b/i },
  { token: 'format:regex', kind: 'format', pattern: /\bregexp?\b|\bregular expressions?\b/i },
  { token: 'format:glob', kind: 'format', pattern: /\bglobs?\b|\bwildcard\b/i },
  { token: 'format:case', kind: 'format', pattern: /\bkebab ?-? ?case\b|\bsnake ?-? ?case\b|\bcamel ?-? ?case\b|\bslugs?\b|\blower ?-? ?case\b|\bupper ?-? ?case\b/i },
  { token: 'format:qualified', kind: 'format', pattern: /\bfully ?-? ?qualified\b|\bcanonical (name|form)\b/i },
  { token: 'format:email', kind: 'format', pattern: /\bemail addresses?\b|\be ?-? ?mail\b/i },

  // Index origin. Off by one is the whole failure and it is silent.
  { token: 'indexing:zero-based', kind: 'indexing', pattern: /\bzero ?-? ?(based|indexed)\b|\b0 ?-? ?(based|indexed)\b|\bstarts? (at|from) 0\b|\bfirst .{0,20}\bis 0\b/i },
  { token: 'indexing:one-based', kind: 'indexing', pattern: /\bone ?-? ?(based|indexed)\b|\b1 ?-? ?(based|indexed)\b|\bstarts? (at|from) 1\b|\bfirst .{0,20}\bis 1\b/i },

  // Interval boundaries.
  { token: 'bound:inclusive', kind: 'bound', pattern: /\binclusive\b|\bup to and including\b|\bincluding the\b/i },
  { token: 'bound:exclusive', kind: 'bound', pattern: /\bexclusive\b|\bexcluding the\b|\bhalf ?-? ?open\b|\bnot including\b/i },

  // Ordering, including argument order inside a tuple.
  { token: 'ordering:direction', kind: 'ordering', pattern: /\bascending\b|\bdescending\b|\bnewest first\b|\boldest first\b|\bmost recent first\b|\bchronological\b|\breverse order\b/i },
  { token: 'ordering:layout', kind: 'ordering', pattern: /\brow ?-? ?major\b|\bcolumn ?-? ?major\b|\bin the order (given|listed|provided)\b/i },
  { token: 'ordering:coordinate', kind: 'ordering', pattern: /\blat(itude)? ?[,/] ?lon(gitude)?\b|\blon(gitude)? ?[,/] ?lat(itude)?\b|\b\[ ?x ?, ?y ?\]\b|\bwidth ?[x,] ?height\b/i },

  // Sign convention.
  { token: 'sign:convention', kind: 'sign', pattern: /\bnegative (values?|numbers?)\b|\bpositive (values?|numbers?)\b|\bunsigned\b|\bsigned\b|\bmay be negative\b/i },

  // Cross-field and cross-call relationships. Nothing local can check these.
  { token: 'reference:external', kind: 'reference', pattern: /\breturned by\b|\bfrom (a|the) (previous|prior|earlier)\b|\bobtained from\b|\bas returned\b|\bmust match the\b|\bthe id of\b|\bissued by\b|\blisted by\b/i },
  { token: 'conditional:cross-field', kind: 'conditional', pattern: /\brequired (when|if|unless)\b|\bonly (when|if|valid with)\b|\bignored (when|if|unless)\b|\bmutually exclusive\b|\bcannot be (used|combined) with\b|\bmust be (greater|less|larger|smaller) than\b|\btogether with\b/i },

  // Values that are not enforced but do change what the model sends.
  { token: 'default:stated', kind: 'default', pattern: /\bdefaults? (to|is)\b|\bif omitted\b|\bwhen omitted\b|\bomit to\b|\bleave (empty|blank|unset)\b/i },
  { token: 'nullability:empty', kind: 'nullability', pattern: /\bnull\b|\bempty (string|array|list|object)\b|\bthe empty\b/i },

  // Lifecycle and side effects. The most expensive thing a trimmer can
  // delete, and the one a token counter is happiest to delete, because
  // warnings are wordy.
  { token: 'lifecycle:deprecated', kind: 'lifecycle', pattern: /\bdeprecated\b|\blegacy\b|\bdo not use\b|\bwill be removed\b|\bprefer\b/i },
  { token: 'effect:irreversible', kind: 'effect', pattern: /\birreversible\b|\bcannot be undone\b|\bpermanent(ly)?\b|\bunrecoverable\b|\bdestroys?\b|\bdeletes? forever\b/i },
  { token: 'effect:side-effect', kind: 'effect', pattern: /\bcharges?\b|\bbills?\b|\bsends? (an )?(email|message|sms|notification)\b|\bnotifies\b|\bpublishe?s\b|\bgoes live\b/i },
  { token: 'effect:dry-run', kind: 'effect', pattern: /\bdry ?-? ?run\b|\bno ?-? ?op\b|\bsimulat(e|ion)\b|\bpreview only\b|\bwithout applying\b/i },
  { token: 'effect:idempotency', kind: 'effect', pattern: /\bidempoten(t|cy)\b|\bexactly once\b|\bat most once\b|\bretry ?-? ?safe\b/i },
  { token: 'effect:rate', kind: 'effect', pattern: /\brate ?-? ?limit(ed|s)?\b|\bthrottled\b|\bquota\b/i },
];

export function buildLexicon(extra?: readonly SignalRule[]): readonly SignalRule[] {
  if (extra === undefined || extra.length === 0) return DEFAULT_LEXICON;
  return [...DEFAULT_LEXICON, ...extra];
}

/** Every signal in a piece of text, with the substring that matched. */
export function signalsIn(text: string, lexicon: readonly SignalRule[] = DEFAULT_LEXICON): Signal[] {
  const found: Signal[] = [];
  for (const rule of lexicon) {
    const match = rule.pattern.exec(text);
    if (match !== null) {
      found.push({ token: rule.token, kind: rule.kind, evidence: match[0] });
    }
  }
  return found;
}

export function signalTokens(text: string, lexicon: readonly SignalRule[] = DEFAULT_LEXICON): Set<string> {
  const tokens = new Set<string>();
  for (const signal of signalsIn(text, lexicon)) tokens.add(signal.token);
  return tokens;
}

/**
 * Signals implied by the `format` keyword.
 *
 * Kept separate from the text lexicon so that a description saying "an
 * RFC 3339 timestamp" on a node that already declares `"format":
 * "date-time"` can be recognised as recoverable: the signal survives the
 * removal because the keyword still carries it.
 */
export function signalsFromFormat(format: string): Set<string> {
  const tokens = new Set<string>();
  switch (format) {
    case 'date-time':
      tokens.add('format:date-time');
      tokens.add('time:iso8601');
      break;
    case 'date':
    case 'time':
      tokens.add(`format:${format}`);
      tokens.add('time:iso8601');
      break;
    case 'duration':
      tokens.add('format:duration');
      tokens.add('time:iso8601');
      break;
    case 'uuid':
      tokens.add('format:uuid');
      break;
    case 'email':
    case 'idn-email':
      tokens.add('format:email');
      break;
    case 'uri':
    case 'uri-reference':
    case 'iri':
      tokens.add('format:uri');
      break;
    case 'ipv4':
    case 'ipv6':
      tokens.add('format:ip');
      break;
    case 'regex':
      tokens.add('format:regex');
      break;
    case 'hostname':
    case 'idn-hostname':
      tokens.add('format:qualified');
      break;
    default:
      tokens.add(`format:${format}`);
  }
  return tokens;
}

const EXAMPLE_SHAPES: ReadonlyArray<{ pattern: RegExp; tokens: readonly string[] }> = [
  { pattern: /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2})?(\.\d+)?(Z|[+-]\d{2}:?\d{2})$/, tokens: ['format:date-time', 'time:iso8601'] },
  { pattern: /^\d{4}-\d{2}-\d{2}$/, tokens: ['format:date', 'time:iso8601'] },
  { pattern: /^P(\d+[YMWD])+(T(\d+[HMS])+)?$/, tokens: ['format:duration', 'time:iso8601'] },
  { pattern: /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/, tokens: ['format:uuid'] },
  { pattern: /^\+[1-9]\d{6,14}$/, tokens: ['format:e164'] },
  { pattern: /^[a-z][a-z0-9+.-]*:\/\//i, tokens: ['format:uri'] },
  { pattern: /^\/[^\s]*$/, tokens: ['format:path'] },
  { pattern: /^v?\d+\.\d+\.\d+([-+][0-9A-Za-z.-]+)?$/, tokens: ['format:semver'] },
  { pattern: /^0x[0-9a-fA-F]+$/, tokens: ['encoding:hex'] },
  { pattern: /^[0-9a-f]{32,}$/, tokens: ['encoding:hex'] },
  { pattern: /^[A-Za-z0-9+/]{16,}={0,2}$/, tokens: ['encoding:base64'] },
  { pattern: /^[a-z0-9]+(-[a-z0-9]+)+$/, tokens: ['format:case'] },
  { pattern: /^\S+@\S+\.\S+$/, tokens: ['format:email'] },
];

/**
 * Signals carried by an example value.
 *
 * An example is not decoration either. On a bare `{"type": "string"}` the
 * single example `"2026-01-02T03:04:05Z"` is the only statement of the
 * shape the tool accepts, so dropping it is a real loss. On a node that
 * already has `"format": "date-time"` the same example is recoverable and
 * dropping it costs nothing.
 */
export function signalsFromExampleValue(value: unknown): Set<string> {
  const tokens = new Set<string>();
  if (typeof value === 'string') {
    for (const shape of EXAMPLE_SHAPES) {
      if (shape.pattern.test(value)) for (const token of shape.tokens) tokens.add(token);
    }
    return tokens;
  }
  if (Array.isArray(value)) {
    for (const entry of value) for (const token of signalsFromExampleValue(entry)) tokens.add(token);
    return tokens;
  }
  if (typeof value === 'number' && !Number.isInteger(value)) tokens.add('scale:fraction');
  return tokens;
}

/**
 * Split an identifier into lowercase words.
 *
 * `timeoutSeconds`, `timeout_seconds` and `timeout-seconds` all become
 * ["timeout", "seconds"], which is what lets the trimmer prove that "The
 * timeout in seconds." adds nothing to a property already named
 * `timeout_seconds`.
 */
export function nameWords(name: string): string[] {
  return name
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .split(/[^A-Za-z0-9]+/)
    .filter((word) => word.length > 0)
    .map((word) => word.toLowerCase());
}

export function signalsFromName(name: string, lexicon: readonly SignalRule[] = DEFAULT_LEXICON): Set<string> {
  return signalTokens(nameWords(name).join(' '), lexicon);
}

/** Stands in for a period that does not end a sentence. */
const MASKED_DOT = String.fromCharCode(1);

const ABBREVIATIONS: ReadonlyArray<[RegExp, string]> = [
  [/\be\.g\./gi, `e${MASKED_DOT}g${MASKED_DOT}`],
  [/\bi\.e\./gi, `i${MASKED_DOT}e${MASKED_DOT}`],
  [/\betc\./gi, `etc${MASKED_DOT}`],
  [/\bvs\./gi, `vs${MASKED_DOT}`],
  [/\bapprox\./gi, `approx${MASKED_DOT}`],
  [/(\d)\.(\d)/g, `$1${MASKED_DOT}$2`],
];

/**
 * Split prose into sentences.
 *
 * Abbreviations and decimal points are masked first. Splitting "e.g. 300"
 * into two sentences would let the pruner weigh "300" on its own, and a
 * bare number with no surrounding context reads as contentless while
 * actually carrying the only concrete statement of the expected magnitude.
 */
export function splitSentences(text: string): string[] {
  let masked = text;
  for (const [pattern, replacement] of ABBREVIATIONS) masked = masked.replace(pattern, replacement);
  return masked
    .split(/(?<=[.!?])\s+/)
    .map((sentence) => sentence.split(MASKED_DOT).join('.').trim())
    .filter((sentence) => sentence.length > 0);
}

export function normalizeWhitespace(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

export function isSubset(subset: ReadonlySet<string>, superset: ReadonlySet<string>): boolean {
  for (const member of subset) if (!superset.has(member)) return false;
  return true;
}

export function missingFrom(subset: ReadonlySet<string>, superset: ReadonlySet<string>): string[] {
  const missing: string[] = [];
  for (const member of subset) if (!superset.has(member)) missing.push(member);
  return missing.sort();
}
