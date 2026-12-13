import { describe, expect, it } from 'vitest';
import {
  SchemaBudgetError,
  locateToolSchema,
  renderSchema,
  trimSchema,
  trimTool,
  trimTools,
  verifyProjection,
} from '../src/index.js';
import type { JsonSchemaObject } from '../src/index.js';

const counter = (rendered: string): number => Math.ceil(rendered.length / 4);

const schema: JsonSchemaObject = {
  type: 'object',
  $comment: 'internal note for maintainers, never meant for the model',
  properties: {
    jobId: { type: 'string', description: 'The job id.' },
    timeout: {
      type: 'integer',
      minimum: 1,
      maximum: 3600,
      description: 'How long to wait before giving up, in seconds.',
    },
    mode: { type: 'string', enum: ['fast', 'thorough'], description: 'One of fast, thorough.' },
  },
  required: ['jobId'],
};

const full = counter(renderSchema(schema, 2));
const budget = trimSchema(schema, { budget: full, counter }).tokens - 20;
const options = { budget, counter };
const expected = trimSchema(schema, options);

const anthropic = { name: 'poll_job', description: 'Poll a job.', input_schema: schema };
const openaiChat = {
  type: 'function',
  function: { name: 'poll_job', description: 'Poll a job.', parameters: schema, strict: true },
};
const openaiResponses = { type: 'function', name: 'poll_job', description: 'Poll a job.', parameters: schema };
const mcp = { name: 'poll_job', title: 'Poll job', inputSchema: schema, annotations: { readOnlyHint: true } };
const hosted = { type: 'web_search_20250305', name: 'web_search' };

describe('locateToolSchema', () => {
  it('recognises each provider shape', () => {
    expect(locateToolSchema(anthropic)).toEqual({ shape: 'anthropic', name: 'poll_job', schema });
    expect(locateToolSchema(openaiChat)).toEqual({ shape: 'openai-chat', name: 'poll_job', schema });
    expect(locateToolSchema(openaiResponses)).toEqual({ shape: 'openai-responses', name: 'poll_job', schema });
    expect(locateToolSchema(mcp)).toEqual({ shape: 'mcp', name: 'poll_job', schema });
  });

  it('returns null for things without a parameter schema', () => {
    expect(locateToolSchema(hosted)).toBeNull();
    expect(locateToolSchema({ type: 'function', function: { name: 'ping' } })).toBeNull();
    expect(locateToolSchema({ name: 'x', parameters: schema })).toBeNull();
    expect(locateToolSchema(null)).toBeNull();
    expect(locateToolSchema('poll_job')).toBeNull();
    expect(locateToolSchema([anthropic])).toBeNull();
  });
});

describe('trimTool', () => {
  it('actually trims: the budget used here is below the untrimmed size', () => {
    expect(budget).toBeLessThan(full);
    expect(expected.tokens).toBeLessThanOrEqual(budget);
    expect(expected.applied.length).toBeGreaterThan(0);
  });

  it('trims an Anthropic tool and keeps every other field', () => {
    const out = trimTool(anthropic, options);
    expect(out.shape).toBe('anthropic');
    expect(out.name).toBe('poll_job');
    expect(out.result).toEqual(expected);
    expect(out.tool).toEqual({ name: 'poll_job', description: 'Poll a job.', input_schema: expected.schema });
  });

  it('trims an OpenAI Chat Completions tool', () => {
    const out = trimTool(openaiChat, options);
    expect(out.shape).toBe('openai-chat');
    expect(out.tool).toEqual({
      type: 'function',
      function: { name: 'poll_job', description: 'Poll a job.', parameters: expected.schema, strict: true },
    });
  });

  it('trims an OpenAI Responses tool', () => {
    const out = trimTool(openaiResponses, options);
    expect(out.shape).toBe('openai-responses');
    expect(out.tool).toEqual({ ...openaiResponses, parameters: expected.schema });
  });

  it('trims an MCP tool', () => {
    const out = trimTool(mcp, options);
    expect(out.shape).toBe('mcp');
    expect(out.tool).toEqual({ ...mcp, inputSchema: expected.schema });
  });

  it('does not modify the input, which stays the enforced schema', () => {
    const before = JSON.stringify(anthropic);
    const out = trimTool(anthropic, options);
    expect(JSON.stringify(anthropic)).toBe(before);
    expect(out.tool.input_schema).not.toBe(schema);
    expect(verifyProjection(anthropic.input_schema, out.tool.input_schema).ok).toBe(true);
  });

  it('keeps the unit sentence, the same as trimSchema does', () => {
    const out = trimTool(mcp, options);
    expect(JSON.stringify(out.tool.inputSchema)).toContain('in seconds');
  });

  it('accepts options as a function of the located tool', () => {
    const seen: string[] = [];
    const out = trimTool(anthropic, (tool) => {
      seen.push(`${tool.shape}:${tool.name}`);
      return options;
    });
    expect(seen).toEqual(['anthropic:poll_job']);
    expect(out.result).toEqual(expected);
  });

  it('refuses something that is not a tool definition', () => {
    try {
      trimTool(hosted, options);
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(SchemaBudgetError);
      expect((error as SchemaBudgetError).code).toBe('invalidSchema');
    }
  });
});

describe('trimTools', () => {
  it('trims a mixed list in order and passes hosted tools through untouched', () => {
    const out = trimTools([anthropic, hosted, openaiChat, mcp], options);
    expect(out.tools).toHaveLength(4);
    expect(out.tools[1]).toBe(hosted);
    expect(out.passedThrough).toEqual([1]);
    expect(out.trimmed.map((t) => t.shape)).toEqual(['anthropic', 'openai-chat', 'mcp']);
    expect(out.tokens).toBe(expected.tokens * 3);
    expect((out.tools[0] as typeof anthropic).input_schema).toEqual(expected.schema);
  });

  it('accepts an MCP tools/list result', () => {
    const out = trimTools({ tools: [mcp] }, options);
    expect(out.tools).toEqual([{ ...mcp, inputSchema: expected.schema }]);
  });

  it('names the tool when a budget cannot be reached and keeps the error code', () => {
    try {
      trimTools([{ ...anthropic, name: 'first' }, { ...anthropic, name: 'second' }], (tool) =>
        tool.name === 'second' ? { budget: 1, counter } : options,
      );
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(SchemaBudgetError);
      expect((error as SchemaBudgetError).code).toBe('budgetUnreachable');
      expect((error as SchemaBudgetError).message).toMatch(/^In tool "second": /);
    }
  });

  it('refuses input that is not a list', () => {
    expect(() => trimTools({} as never, options)).toThrow(SchemaBudgetError);
    expect(() => trimTools(null as never, options)).toThrow(SchemaBudgetError);
  });
});
