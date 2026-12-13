/**
 * Adapters for the tool definition shapes a real agent setup holds.
 *
 * `trimSchema` takes a bare JSON Schema. Nobody holds a bare JSON Schema:
 * they hold an Anthropic tool (`input_schema`), an OpenAI function tool in
 * Chat Completions form (`function.parameters`) or Responses form
 * (`parameters` at the top level), or an MCP `tools/list` entry
 * (`inputSchema`). These helpers find the schema inside each shape, trim
 * it with the same rules, and hand back a tool of the same shape.
 *
 * Only the parameter schema is touched. The tool's name, its top level
 * description and every other field are returned exactly as given.
 */

import { trimSchema } from './trim.js';
import { SchemaBudgetError } from './types.js';
import type { JsonSchema, TrimOptions, TrimResult } from './types.js';

export type ToolShape = 'anthropic' | 'openai-chat' | 'openai-responses' | 'mcp';

export interface LocatedToolSchema {
  shape: ToolShape;
  /** The tool name, or an empty string when the definition has none. */
  name: string;
  /** The parameter schema exactly as found in the definition. */
  schema: JsonSchema;
}

export interface TrimmedTool<T = unknown> {
  /** A copy of the input with only its parameter schema replaced. */
  tool: T;
  shape: ToolShape;
  name: string;
  result: TrimResult;
}

export interface TrimmedToolSet<T = unknown> {
  /** Same length and order as the input. */
  tools: T[];
  /** One entry per tool that had a schema. */
  trimmed: TrimmedTool<T>[];
  /** Indexes of entries returned untouched because they carry no schema. */
  passedThrough: number[];
  /** Sum of `result.tokens` over `trimmed`. Schemas only, not whole tools. */
  tokens: number;
}

export type ToolTrimOptions = TrimOptions | ((tool: LocatedToolSchema) => TrimOptions);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isSchema(value: unknown): value is JsonSchema {
  return typeof value === 'boolean' || isRecord(value);
}

function nameOf(value: Record<string, unknown>): string {
  return typeof value.name === 'string' ? value.name : '';
}

/**
 * Finds the parameter schema inside a provider tool definition.
 *
 * Returns null for anything without one, which includes provider hosted
 * tools such as `{ type: 'web_search_20250305', name: 'web_search' }` and
 * OpenAI function tools declared without `parameters`.
 */
export function locateToolSchema(tool: unknown): LocatedToolSchema | null {
  if (!isRecord(tool)) return null;
  if (isSchema(tool.input_schema)) {
    return { shape: 'anthropic', name: nameOf(tool), schema: tool.input_schema };
  }
  if (isSchema(tool.inputSchema)) {
    return { shape: 'mcp', name: nameOf(tool), schema: tool.inputSchema };
  }
  if (isRecord(tool.function) && isSchema(tool.function.parameters)) {
    return { shape: 'openai-chat', name: nameOf(tool.function), schema: tool.function.parameters };
  }
  if (tool.type === 'function' && isSchema(tool.parameters)) {
    return { shape: 'openai-responses', name: nameOf(tool), schema: tool.parameters };
  }
  return null;
}

function withSchema(tool: Record<string, unknown>, shape: ToolShape, schema: JsonSchema): unknown {
  switch (shape) {
    case 'anthropic':
      return { ...tool, input_schema: schema };
    case 'mcp':
      return { ...tool, inputSchema: schema };
    case 'openai-chat':
      return { ...tool, function: { ...(tool.function as Record<string, unknown>), parameters: schema } };
    case 'openai-responses':
      return { ...tool, parameters: schema };
  }
}

function optionsFor(options: ToolTrimOptions, located: LocatedToolSchema): TrimOptions {
  return typeof options === 'function' ? options(located) : options;
}

/**
 * Trims the parameter schema of one tool definition and returns a tool of
 * the same shape. The budget applies to the schema, not the whole tool.
 *
 * The input is not modified. Keep it: it is still what you validate the
 * model's arguments against.
 */
export function trimTool<T>(tool: T, options: ToolTrimOptions): TrimmedTool<T> {
  const located = locateToolSchema(tool);
  if (located === null) {
    throw new SchemaBudgetError(
      'This is not a tool definition with a parameter schema. Expected an Anthropic tool ' +
        '(input_schema), an OpenAI function tool (function.parameters or type "function" with ' +
        'parameters), or an MCP tool (inputSchema).',
      'invalidSchema',
    );
  }
  const result = trimSchema(located.schema, optionsFor(options, located));
  return {
    tool: withSchema(tool as Record<string, unknown>, located.shape, result.schema) as T,
    shape: located.shape,
    name: located.name,
    result,
  };
}

/**
 * Trims every tool in a list, each to the same per schema budget.
 *
 * Accepts a plain array or an MCP `tools/list` result (`{ tools: [...] }`).
 * Entries without a parameter schema, such as provider hosted tools, are
 * returned untouched and their indexes are listed in `passedThrough`.
 * A failure names the tool it happened in and keeps the original error code.
 */
export function trimTools<T = unknown>(
  tools: readonly T[] | { tools: readonly T[] },
  options: ToolTrimOptions,
): TrimmedToolSet<T> {
  const list = Array.isArray(tools) ? tools : (tools as { tools: readonly T[] })?.tools;
  if (!Array.isArray(list)) {
    throw new SchemaBudgetError(
      'trimTools expects an array of tool definitions or an object with a tools array.',
      'badConfig',
    );
  }
  const out: T[] = [];
  const trimmed: TrimmedTool<T>[] = [];
  const passedThrough: number[] = [];
  let tokens = 0;
  list.forEach((tool: T, index: number) => {
    const located = locateToolSchema(tool);
    if (located === null) {
      out.push(tool);
      passedThrough.push(index);
      return;
    }
    let one: TrimmedTool<T>;
    try {
      one = trimTool(tool, options);
    } catch (error) {
      if (error instanceof SchemaBudgetError) {
        const label = located.name === '' ? `tool at index ${index}` : `tool "${located.name}"`;
        throw new SchemaBudgetError(`In ${label}: ${error.message}`, error.code, error.violations);
      }
      throw error;
    }
    out.push(one.tool);
    trimmed.push(one);
    tokens += one.result.tokens;
  });
  return { tools: out, trimmed, passedThrough, tokens };
}
