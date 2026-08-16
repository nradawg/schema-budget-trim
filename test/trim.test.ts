import { describe, expect, it } from 'vitest';
import {
  SchemaBudgetError,
  estimateSchemaTokens,
  renderSchema,
  trimSchema,
  verifyProjection,
} from '../src/index.js';
import type { JsonSchema, JsonSchemaObject } from '../src/index.js';

/** A stand-in tokenizer. Deterministic, so every budget below is exact. */
const counter = (rendered: string): number => Math.ceil(rendered.length / 4);

function tokensOf(schema: JsonSchema, indent = 2): number {
  return counter(renderSchema(schema, indent));
}

const pollJob: JsonSchemaObject = {
  type: 'object',
  title: 'Poll Job',
  $comment: 'added in ticket 4417, remove once the old poller is gone',
  properties: {
    jobId: { type: 'string', title: 'Job Id', description: 'The job id.' },
    timeout: {
      type: 'integer',
      minimum: 1,
      maximum: 3600,
      description: 'How long to wait before giving up, in seconds. See the documentation for details.',
    },
    mode: { type: 'string', enum: ['fast', 'thorough'], description: 'One of fast, thorough.' },
    startedAt: { type: 'string', examples: ['2026-01-02T03:04:05Z'] },
  },
  required: ['jobId'],
  additionalProperties: false,
  $defs: { Unused: { type: 'string', description: 'nothing references this' } },
};

function deepGet(schema: unknown, path: readonly string[]): unknown {
  let current: unknown = schema;
  for (const segment of path) {
    if (current === null || typeof current !== 'object') return undefined;
    current = (current as Record<string, unknown>)[segment];
  }
  return current;
}

/**
 * The trimmer this library exists to argue with: descriptions are prose, so
 * they go first, and enums get shortened when prose runs out.
 */
function naiveTrim(schema: JsonSchemaObject, enumCap = 5): JsonSchemaObject {
  const copy = structuredClone(schema);
  const walk = (node: unknown): void => {
    if (Array.isArray(node)) {
      node.forEach(walk);
      return;
    }
    if (node === null || typeof node !== 'object') return;
    const record = node as Record<string, unknown>;
    delete record['description'];
    delete record['title'];
    delete record['examples'];
    const values = record['enum'];
    if (Array.isArray(values) && values.length > enumCap) record['enum'] = values.slice(0, enumCap);
    for (const value of Object.values(record)) walk(value);
  };
  walk(copy);
  return copy;
}

describe('trimming when it fits', () => {
  it('returns the schema untouched when the budget is already met', () => {
    const budget = tokensOf(pollJob) + 50;
    const result = trimSchema(pollJob, { budget, counter });
    expect(result.applied).toEqual([]);
    expect(result.schema).toEqual(pollJob);
    expect(result.rendered).toBe(renderSchema(pollJob, 2));
  });

  it('never mutates the schema it was given', () => {
    const before = JSON.stringify(pollJob);
    trimSchema(pollJob, { budget: 100, counter });
    expect(JSON.stringify(pollJob)).toBe(before);
  });

  it('reaches for the free rendering change before touching any text', () => {
    const result = trimSchema(pollJob, { budget: tokensOf(pollJob) - 5, counter });
    expect(result.applied.map((move) => move.kind)).toEqual(['compact-rendering']);
    expect(result.rendered).toBe(renderSchema(result.schema, 0));
    expect(JSON.parse(result.rendered)).toEqual(pollJob);
  });
});

describe('the lossless tier', () => {
  it('removes $comment, which the specification reserves for maintainers', () => {
    const result = trimSchema(pollJob, { budget: 130, counter });
    expect(result.applied.some((move) => move.kind === 'drop-comment')).toBe(true);
    expect(result.schema).not.toHaveProperty('$comment');
  });

  it('removes a definition nothing references', () => {
    const result = trimSchema(pollJob, { budget: 130, counter });
    expect(result.applied.some((move) => move.kind === 'prune-unreferenced-def')).toBe(true);
    expect(deepGet(result.schema, ['$defs'])).toBeUndefined();
  });

  it('inlines a definition with exactly one reference', () => {
    const schema: JsonSchemaObject = {
      type: 'object',
      properties: { region: { $ref: '#/$defs/Region' } },
      $defs: { Region: { type: 'string', enum: ['us-east-1', 'eu-west-1'] } },
    };
    const result = trimSchema(schema, { budget: tokensOf(schema, 0) - 2, counter });
    expect(result.applied.some((move) => move.kind === 'inline-single-use-def')).toBe(true);
    expect(deepGet(result.schema, ['properties', 'region', 'enum'])).toEqual(['us-east-1', 'eu-west-1']);
    expect(deepGet(result.schema, ['$defs'])).toBeUndefined();
  });

  it('leaves a definition with two references where it is', () => {
    const schema: JsonSchemaObject = {
      type: 'object',
      properties: { from: { $ref: '#/$defs/Region' }, to: { $ref: '#/$defs/Region' } },
      $defs: { Region: { type: 'string', enum: ['us-east-1', 'eu-west-1'] } },
    };
    const result = trimSchema(schema, { budget: tokensOf(schema, 0), counter });
    expect(result.applied.some((move) => move.kind === 'inline-single-use-def')).toBe(false);
    expect(deepGet(result.schema, ['$defs', 'Region'])).toBeDefined();
  });

  it('does not try to inline a recursive definition', () => {
    const schema: JsonSchemaObject = {
      $ref: '#/$defs/Node',
      $defs: {
        Node: { type: 'object', properties: { child: { $ref: '#/$defs/Node' } } },
      },
    };
    const result = trimSchema(schema, { budget: tokensOf(schema, 0), counter });
    expect(result.applied.some((move) => move.kind === 'inline-single-use-def')).toBe(false);
    expect(verifyProjection(schema, result.schema).ok).toBe(true);
  });
});

describe('the annotation tiers', () => {
  it('drops a description that only restates the enum', () => {
    const result = trimSchema(pollJob, { budget: 110, counter });
    expect(deepGet(result.schema, ['properties', 'mode', 'description'])).toBeUndefined();
    expect(deepGet(result.schema, ['properties', 'mode', 'enum'])).toEqual(['fast', 'thorough']);
  });

  it('drops a description that only restates the property name', () => {
    const result = trimSchema(pollJob, { budget: 110, counter });
    expect(deepGet(result.schema, ['properties', 'jobId', 'description'])).toBeUndefined();
  });

  it('keeps the description that states the unit, at every budget it can meet', () => {
    for (const budget of [150, 130, 110, 100, 92]) {
      const result = trimSchema(pollJob, { budget, counter });
      const description = deepGet(result.schema, ['properties', 'timeout', 'description']);
      expect(String(description)).toContain('seconds');
    }
  });

  it('prunes the decorative sentence out of a description worth keeping', () => {
    const result = trimSchema(pollJob, { budget: 92, counter });
    expect(deepGet(result.schema, ['properties', 'timeout', 'description'])).toBe(
      'How long to wait before giving up, in seconds.',
    );
  });

  it('leaves the whole description alone when sentence pruning is off', () => {
    expect(() => trimSchema(pollJob, { budget: 92, counter, allowSentencePruning: false })).toThrow(
      SchemaBudgetError,
    );
  });

  it('keeps examples that are the only statement of the accepted shape', () => {
    const result = trimSchema(pollJob, { budget: 92, counter });
    expect(deepGet(result.schema, ['properties', 'startedAt', 'examples'])).toEqual(['2026-01-02T03:04:05Z']);
  });

  it('drops the same examples once format says the same thing', () => {
    const schema = structuredClone(pollJob);
    const startedAt = deepGet(schema, ['properties', 'startedAt']) as JsonSchemaObject;
    startedAt['format'] = 'date-time';
    const result = trimSchema(schema, { budget: 90, counter });
    expect(deepGet(result.schema, ['properties', 'startedAt', 'examples'])).toBeUndefined();
    expect(deepGet(result.schema, ['properties', 'startedAt', 'format'])).toBe('date-time');
  });

  it('drops a title that echoes the property name', () => {
    const result = trimSchema(pollJob, { budget: 100, counter });
    expect(deepGet(result.schema, ['properties', 'jobId', 'title'])).toBeUndefined();
  });

  it('never drops default, deprecated or readOnly, which change what the model sends', () => {
    const schema: JsonSchemaObject = {
      type: 'object',
      properties: {
        retries: { type: 'integer', default: 3, deprecated: true, readOnly: false, description: 'An integer.' },
      },
    };
    const result = trimSchema(schema, { budget: tokensOf(schema, 0) - 3, counter });
    const node = deepGet(result.schema, ['properties', 'retries']) as JsonSchemaObject;
    expect(node['default']).toBe(3);
    expect(node['deprecated']).toBe(true);
    expect(node['readOnly']).toBe(false);
    expect(node['description']).toBeUndefined();
  });

  it('keeps an unknown keyword rather than assuming it is decoration', () => {
    const schema: JsonSchemaObject = {
      type: 'object',
      properties: { name: { type: 'string', 'x-enforced-charset': 'ascii', description: 'A string.' } },
    };
    const result = trimSchema(schema, { budget: tokensOf(schema, 0) - 2, counter });
    expect(deepGet(result.schema, ['properties', 'name', 'x-enforced-charset'])).toBe('ascii');
  });
});

describe('the unit problem, stated directly', () => {
  const enforced: JsonSchemaObject = {
    type: 'object',
    properties: {
      timeout: { type: 'integer', minimum: 1, maximum: 3600, description: 'How long to wait, in seconds.' },
    },
    required: ['timeout'],
  };

  it('refuses the budget rather than dropping the unit', () => {
    let thrown: SchemaBudgetError | undefined;
    try {
      trimSchema(enforced, { budget: 20, counter });
    } catch (error) {
      thrown = error as SchemaBudgetError;
    }
    expect(thrown?.code).toBe('budgetUnreachable');
    expect(thrown?.message).toContain('unit:second');
    expect(thrown?.message).toContain('Raise the budget');
  });

  it('drops the very same sentence when the property name carries the unit', () => {
    const renamed: JsonSchemaObject = {
      type: 'object',
      properties: {
        timeout_seconds: {
          type: 'integer',
          minimum: 1,
          maximum: 3600,
          description: 'The timeout in seconds.',
        },
      },
      required: ['timeout_seconds'],
    };
    const result = trimSchema(renamed, { budget: 40, counter });
    expect(deepGet(result.schema, ['properties', 'timeout_seconds', 'description'])).toBeUndefined();
    expect(verifyProjection(renamed, result.schema).ok).toBe(true);
  });

  it('catches the naive trimmer losing the unit, with nothing else changed', () => {
    const naive = naiveTrim(enforced);
    const report = verifyProjection(enforced, naive);
    expect(report.ok).toBe(false);
    const lost = report.violations.find((violation) => violation.kind === 'lost-signal');
    expect(lost?.path).toBe('#/properties/timeout');
    expect(lost?.detail).toContain('unit:second');
    // The point of the example: the naive projection is still a perfectly
    // valid schema, and the value it invites is still accepted.
    expect(deepGet(naive, ['properties', 'timeout', 'minimum'])).toBe(1);
    expect(deepGet(naive, ['properties', 'timeout', 'maximum'])).toBe(3600);
  });

  it('catches a lost side effect warning the same way', () => {
    const destructive: JsonSchemaObject = {
      type: 'object',
      properties: {
        purge: { type: 'boolean', description: 'Also delete every version. This cannot be undone.' },
      },
    };
    const report = verifyProjection(destructive, naiveTrim(destructive));
    expect(report.ok).toBe(false);
    expect(report.violations.some((violation) => violation.detail.includes('effect:irreversible'))).toBe(true);
  });

  it('catches a lost index origin the same way', () => {
    const paged: JsonSchemaObject = {
      type: 'object',
      properties: { page: { type: 'integer', description: 'Which page to fetch, 1-indexed.' } },
    };
    const report = verifyProjection(paged, naiveTrim(paged));
    expect(report.violations.some((violation) => violation.detail.includes('indexing:one-based'))).toBe(true);
  });
});

describe('enums are never shortened', () => {
  const regions = ['us-east-1', 'us-west-2', 'eu-west-1', 'eu-central-1', 'ap-south-1', 'sa-east-1'];
  const enforced: JsonSchemaObject = {
    type: 'object',
    properties: { region: { type: 'string', enum: regions } },
  };

  it('keeps every value or fails, and never returns a shorter list', () => {
    const result = trimSchema(enforced, { budget: tokensOf(enforced, 0), counter });
    expect(deepGet(result.schema, ['properties', 'region', 'enum'])).toEqual(regions);
    expect(() => trimSchema(enforced, { budget: 10, counter })).toThrow(/does not fit in 10 tokens/);
  });

  it('reports a truncated enum as a weakening, not a saving', () => {
    const report = verifyProjection(enforced, naiveTrim(enforced, 3));
    expect(report.ok).toBe(false);
    const weakened = report.violations.find((violation) => violation.kind === 'weakened-constraint');
    expect(weakened?.path).toBe('#/properties/region');
    expect(weakened?.detail).toContain('enum');
  });

  it('warns when one enum dominates the budget', () => {
    const result = trimSchema(enforced, { budget: 500, counter });
    expect(result.warnings.some((warning) => warning.includes('enum of 6 values'))).toBe(true);
  });
});

describe('optional property removal', () => {
  const enforced: JsonSchemaObject = {
    type: 'object',
    properties: {
      jobId: { type: 'string' },
      verbose: { type: 'boolean', description: 'Include the per step trace in the response.' },
    },
    required: ['jobId'],
  };

  it('is never chosen on the library initiative', () => {
    expect(() => trimSchema(enforced, { budget: 20, counter })).toThrow(/dropOptionalProperties/);
  });

  it('removes exactly the property the caller approved', () => {
    const result = trimSchema(enforced, {
      budget: 20,
      counter,
      dropOptionalProperties: ['#/properties/verbose'],
    });
    expect(deepGet(result.schema, ['properties', 'verbose'])).toBeUndefined();
    expect(deepGet(result.schema, ['properties', 'jobId'])).toBeDefined();
    expect(result.applied.some((move) => move.kind === 'drop-optional-property')).toBe(true);
  });

  it('refuses to hide a required property', () => {
    expect(() =>
      trimSchema(enforced, { budget: 20, counter, dropOptionalProperties: ['#/properties/jobId'] }),
    ).toThrow(/appears in a "required" array/);
  });

  it('refuses a path that is not in the schema', () => {
    expect(() =>
      trimSchema(enforced, { budget: 20, counter, dropOptionalProperties: ['#/properties/nope'] }),
    ).toThrow(/does not exist in this schema/);
  });

  it('refuses a path that is not a property', () => {
    expect(() =>
      trimSchema(enforced, { budget: 20, counter, dropOptionalProperties: ['#/items'] }),
    ).toThrow(/not the instance path of a property/);
  });

  it('refuses to delete through a shared definition', () => {
    const shared: JsonSchemaObject = {
      type: 'object',
      properties: { from: { $ref: '#/$defs/Point' }, to: { $ref: '#/$defs/Point' } },
      $defs: {
        Point: { type: 'object', properties: { x: { type: 'number' }, label: { type: 'string' } } },
      },
    };
    expect(() =>
      trimSchema(shared, { budget: 10, counter, dropOptionalProperties: ['#/properties/from/properties/label'] }),
    ).toThrow(/reached through a shared definition/);
  });
});

describe('the projection gate', () => {
  it('passes an unchanged copy', () => {
    expect(verifyProjection(pollJob, structuredClone(pollJob)).ok).toBe(true);
  });

  it('reports a removed property as weaker unless it was approved', () => {
    const projection = structuredClone(pollJob);
    delete (projection['properties'] as Record<string, unknown>)['startedAt'];
    expect(verifyProjection(pollJob, projection).ok).toBe(false);
    const allowed = verifyProjection(pollJob, projection, { allowMissing: ['#/properties/startedAt'] });
    expect(allowed.violations.filter((violation) => violation.severity === 'weaker')).toEqual([]);
  });

  it('reports an invented property as divergent rather than weaker', () => {
    const projection = structuredClone(pollJob);
    (projection['properties'] as Record<string, unknown>)['ttl'] = { type: 'integer' };
    const report = verifyProjection(pollJob, projection);
    expect(report.ok).toBe(true);
    expect(report.violations.some((violation) => violation.kind === 'added-node')).toBe(true);
  });

  it('reports a rule the validator does not enforce as divergent', () => {
    const projection = structuredClone(pollJob);
    (deepGet(projection, ['properties', 'timeout']) as JsonSchemaObject)['multipleOf'] = 5;
    const report = verifyProjection(pollJob, projection);
    expect(report.ok).toBe(true);
    expect(report.violations.some((violation) => violation.kind === 'added-constraint')).toBe(true);
  });

  it('does not care where a shared definition is written', () => {
    const withRef: JsonSchemaObject = {
      type: 'object',
      properties: { region: { $ref: '#/$defs/Region' } },
      $defs: { Region: { type: 'string', enum: ['a', 'b'] } },
    };
    const inlined: JsonSchemaObject = {
      type: 'object',
      properties: { region: { type: 'string', enum: ['a', 'b'] } },
    };
    expect(verifyProjection(withRef, inlined).ok).toBe(true);
  });

  it('treats a reordered enum as the same constraint and a shortened one as not', () => {
    const enforced: JsonSchemaObject = { type: 'string', enum: ['a', 'b', 'c'] };
    expect(verifyProjection(enforced, { type: 'string', enum: ['c', 'a', 'b'] }).ok).toBe(true);
    expect(verifyProjection(enforced, { type: 'string', enum: ['a', 'b'] }).ok).toBe(false);
  });

  it('sees through allOf when comparing constraints', () => {
    const enforced: JsonSchemaObject = {
      allOf: [{ type: 'string' }, { maxLength: 10, description: 'At most 10 characters.' }],
    };
    const stripped: JsonSchemaObject = { allOf: [{ type: 'string' }, {}] };
    const report = verifyProjection(enforced, stripped);
    expect(report.ok).toBe(false);
    expect(report.violations.some((violation) => violation.path === '#/allOf/1')).toBe(true);
  });

  it('holds on every projection this library produces', () => {
    for (const budget of [200, 150, 130, 110, 100, 92]) {
      const result = trimSchema(pollJob, { budget, counter });
      expect(verifyProjection(pollJob, result.schema).ok).toBe(true);
      expect(result.tokens).toBeLessThanOrEqual(budget);
    }
  });
});

describe('refusing what cannot be reasoned about', () => {
  it('refuses a reference to another document', () => {
    expect(() => trimSchema({ $ref: 'https://example.com/tool.json' }, { budget: 50, counter })).toThrow(
      /points outside this document/,
    );
  });

  it('refuses a reference with no target', () => {
    const schema: JsonSchemaObject = { type: 'object', properties: { a: { $ref: '#/$defs/Missing' } } };
    expect(() => trimSchema(schema, { budget: 50, counter })).toThrow(/does not resolve to a schema/);
  });

  it('refuses a nested $id, which would re-base every reference below it', () => {
    const schema: JsonSchemaObject = {
      type: 'object',
      properties: { a: { $id: 'https://example.com/a', type: 'string' } },
    };
    expect(() => trimSchema(schema, { budget: 50, counter })).toThrow(/re-bases every reference/);
  });

  it('refuses a boolean schema at the top level', () => {
    expect(() => trimSchema(true, { budget: 50, counter })).toThrow(/accepts everything/);
  });

  it('refuses something that is not a schema at all', () => {
    expect(() => trimSchema(null as unknown as JsonSchema, { budget: 50, counter })).toThrow(
      /must be a JSON object or a boolean/,
    );
  });
});

describe('configuration is checked before anything is edited', () => {
  it('refuses a budget that is not a positive whole number', () => {
    expect(() => trimSchema(pollJob, { budget: 0, counter })).toThrow(/positive whole number/);
    expect(() => trimSchema(pollJob, { budget: 12.5, counter })).toThrow(/positive whole number/);
  });

  it('refuses a missing counter', () => {
    expect(() => trimSchema(pollJob, { budget: 100 } as never)).toThrow(/counter is required/);
  });

  it('refuses the built in estimate as a counter', () => {
    expect(() => trimSchema(pollJob, { budget: 100, counter: estimateSchemaTokens })).toThrow(
      /not accepted as a counter/,
    );
  });

  it('refuses an indent outside the printable range', () => {
    expect(() => trimSchema(pollJob, { budget: 100, counter, indent: 20 })).toThrow(/between 0 and 8/);
  });

  it('refuses a counter that returns NaN instead of failing', () => {
    let thrown: SchemaBudgetError | undefined;
    try {
      trimSchema(pollJob, { budget: 100, counter: () => Number.NaN });
    } catch (error) {
      thrown = error as SchemaBudgetError;
    }
    expect(thrown?.code).toBe('badConfig');
    expect(thrown?.message).toContain('NaN');
  });

  it('refuses a counter that returns a negative number', () => {
    expect(() => trimSchema(pollJob, { budget: 100, counter: () => -1 })).toThrow(/returned -1/);
  });

  it('refuses a counter that returns something other than a number', () => {
    expect(() => trimSchema(pollJob, { budget: 100, counter: (() => '40') as never })).toThrow(/returned 40/);
  });
});

describe('warnings about the input', () => {
  it('names a dimensional number that has no unit anywhere', () => {
    const schema: JsonSchemaObject = {
      type: 'object',
      properties: { timeout: { type: 'integer', description: 'How long to wait.' } },
    };
    const result = trimSchema(schema, { budget: 200, counter });
    expect(result.warnings.some((warning) => warning.includes('nothing in the schema states its unit'))).toBe(true);
  });

  it('stays quiet once the name states the unit', () => {
    const schema: JsonSchemaObject = {
      type: 'object',
      properties: { timeout_ms: { type: 'integer', description: 'How long to wait.' } },
    };
    expect(trimSchema(schema, { budget: 200, counter }).warnings).toEqual([]);
  });

  it('stays quiet once the description states the unit', () => {
    const schema: JsonSchemaObject = {
      type: 'object',
      properties: { timeout: { type: 'integer', description: 'How long to wait, in seconds.' } },
    };
    expect(trimSchema(schema, { budget: 200, counter }).warnings).toEqual([]);
  });
});

describe('the report', () => {
  it('explains every move it made in a full sentence', () => {
    const result = trimSchema(pollJob, { budget: 92, counter });
    expect(result.applied.length).toBeGreaterThan(2);
    for (const move of result.applied) {
      expect(move.why.length).toBeGreaterThan(30);
      expect(move.pointer.startsWith('#')).toBe(true);
    }
  });

  it('explains what it kept and which signal each kept item carries', () => {
    const result = trimSchema(pollJob, { budget: 92, counter });
    const timeout = result.kept.find((entry) => entry.pointer === '#/properties/timeout/description');
    expect(timeout?.signals).toContain('unit:second');
    expect(timeout?.why).toContain('unit:second');
  });

  it('measures the string it returns, not one the caller has to rebuild', () => {
    const result = trimSchema(pollJob, { budget: 92, counter });
    expect(counter(result.rendered)).toBe(result.tokens);
    expect(JSON.parse(result.rendered)).toEqual(result.schema);
  });
});
