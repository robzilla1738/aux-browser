// Conservative schema-guided tool input auto-repair (inspired by MIT anomalyco/opencode
// plugin/tool-input-repair.ts and MIT NousResearch/hermes-agent tools/arg_coercion.py).
// Fixes common BYOK / open-weight / MCP argument serialization glitches before schema validation
// without silently corrupting large integers, losing data, or masking genuinely wrong calls.
import {validateToolArguments} from '@earendil-works/pi-ai';
import type {AgentTool} from '@earendil-works/pi-agent-core';

type JsonSchema = {
  type?: string | string[];
  properties?: Record<string, JsonSchema>;
  required?: string[];
  items?: JsonSchema | JsonSchema[];
  additionalProperties?: boolean | JsonSchema;
  anyOf?: JsonSchema[];
  oneOf?: JsonSchema[];
  allOf?: JsonSchema[];
  enum?: unknown[];
  const?: unknown;
  $ref?: string;
  $defs?: Record<string, JsonSchema>;
  definitions?: Record<string, JsonSchema>;
};

export interface ToolInputRepairResult {
  args: Record<string, unknown>;
  repaired: boolean;
  repairs: string[];
}

const MAX_REPAIR_DEPTH = 12;

/** Common cross-model / cross-harness parameter aliases mapped to canonical parameter names. */
const PARAMETER_ALIAS_GROUPS: readonly (readonly string[])[] = [
  ['path', 'file_path', 'filePath', 'filepath', 'filename', 'file'],
  ['command', 'cmd', 'script'],
  ['oldText', 'old_text', 'old_string', 'oldString'],
  ['newText', 'new_text', 'new_string', 'newString'],
  ['max_results', 'maxResults', 'limit', 'maxItems'],
  ['query', 'q', 'search_query', 'searchQuery'],
  ['queries', 'search_queries', 'searchQueries'],
  ['working_dir', 'workingDir', 'cwd', 'directory', 'dir'],
  ['url', 'uri', 'href'],
  ['timeout', 'timeout_ms', 'timeoutMs'],
  ['content', 'text', 'body', 'data'],
  ['pattern', 'regex', 'glob'],
];

const ALIAS_LOOKUP = new Map<string, readonly string[]>();
for (const group of PARAMETER_ALIAS_GROUPS) {
  for (const name of group) ALIAS_LOOKUP.set(name, group);
}

const toSnakeCase = (name: string) => name.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase();
const toCamelCase = (name: string) => name.replace(/_([a-z0-9])/g, (_, ch: string) => ch.toUpperCase());

function resolveSchema(schema: JsonSchema | undefined, root: JsonSchema): JsonSchema | undefined {
  if (!schema || typeof schema !== 'object') return undefined;
  let current: JsonSchema = schema;
  const seen = new Set<string>();
  while (typeof current.$ref === 'string' && !seen.has(current.$ref)) {
    seen.add(current.$ref);
    const match = /^#\/(\$defs|definitions)\/(.+)$/.exec(current.$ref);
    if (!match) break;
    const container = match[1] === '$defs' ? root.$defs : root.definitions;
    const target = container?.[match[2]!];
    if (!target) break;
    current = target;
  }
  return current;
}

function schemaTypes(schema: JsonSchema | undefined, root: JsonSchema): Set<string> {
  const out = new Set<string>();
  const resolved = resolveSchema(schema, root);
  if (!resolved) return out;
  if (typeof resolved.type === 'string') out.add(resolved.type);
  else if (Array.isArray(resolved.type)) for (const t of resolved.type) if (typeof t === 'string') out.add(t);
  if (resolved.properties && !out.size) out.add('object');
  if (resolved.items && !out.size) out.add('array');
  for (const branch of [...(resolved.anyOf ?? []), ...(resolved.oneOf ?? []), ...(resolved.allOf ?? [])]) {
    for (const t of schemaTypes(branch, root)) out.add(t);
  }
  return out;
}

function pickUnionBranch(schema: JsonSchema, root: JsonSchema, value: unknown): JsonSchema {
  const branches = [...(schema.anyOf ?? []), ...(schema.oneOf ?? [])]
    .map(branch => resolveSchema(branch, root))
    .filter((branch): branch is JsonSchema => !!branch);
  if (!branches.length) return schema;
  const nonNull = branches.filter(branch => branch.type !== 'null');
  if (nonNull.length === 1) return nonNull[0]!;
  if (value !== null && value !== undefined) {
    const jsType = Array.isArray(value) ? 'array' : typeof value;
    const exact = nonNull.find(branch => schemaTypes(branch, root).has(jsType) || (jsType === 'number' && schemaTypes(branch, root).has('integer')));
    if (exact) return exact;
  }
  return nonNull[0] ?? schema;
}

/** Parses an integer string safely without silently losing precision beyond JS safe integers. */
function parseSafeInteger(raw: string): number | undefined {
  const trimmed = raw.trim();
  if (!/^[+-]?\d+$/.test(trimmed)) return undefined;
  try {
    const big = BigInt(trimmed);
    if (big > BigInt(Number.MAX_SAFE_INTEGER) || big < BigInt(Number.MIN_SAFE_INTEGER)) return undefined;
    const num = Number(big);
    return Number.isSafeInteger(num) ? num : undefined;
  } catch {
    return undefined;
  }
}

/** Parses a finite decimal/float string safely without precision loss on huge integer-like strings. */
function parseSafeNumber(raw: string): number | undefined {
  const trimmed = raw.trim();
  if (!trimmed || !/^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(trimmed)) return undefined;
  if (/^[+-]?\d+$/.test(trimmed)) return parseSafeInteger(trimmed);
  const num = Number(trimmed);
  return Number.isFinite(num) ? num : undefined;
}

function tryParseJson(raw: string): {ok: true; value: unknown} | {ok: false} {
  const trimmed = raw.trim();
  if (!trimmed) return {ok: false};
  try {
    return {ok: true, value: JSON.parse(trimmed)};
  } catch {
    return {ok: false};
  }
}

function repairValue(value: unknown, rawSchema: JsonSchema | undefined, root: JsonSchema, pathLabel: string, repairs: string[], depth: number): unknown {
  if (depth > MAX_REPAIR_DEPTH) return value;
  const resolved = resolveSchema(rawSchema, root);
  if (!resolved) return value;
  const schema = (resolved.anyOf || resolved.oneOf) && !resolved.type ? pickUnionBranch(resolved, root, value) : resolved;
  const types = schemaTypes(resolved, root);

  if (value === null || value === undefined) return value;

  // 0. BigInt-safe handling: stringify for string schemas or convert safe integers for number schemas.
  if (typeof value === 'bigint') {
    if (types.has('string')) {
      repairs.push(`${pathLabel}: converted bigint to string`);
      return value.toString();
    }
    if ((types.has('integer') || types.has('number')) && value >= BigInt(Number.MIN_SAFE_INTEGER) && value <= BigInt(Number.MAX_SAFE_INTEGER)) {
      repairs.push(`${pathLabel}: converted safe bigint to number`);
      return Number(value);
    }
    return value.toString();
  }

  // 1. Stringified JSON object or array
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (types.has('object') && !types.has('string') && trimmed.startsWith('{') && trimmed.endsWith('}')) {
      const parsed = tryParseJson(trimmed);
      if (parsed.ok && parsed.value && typeof parsed.value === 'object' && !Array.isArray(parsed.value)) {
        repairs.push(`${pathLabel}: parsed stringified JSON object`);
        return repairValue(parsed.value, schema, root, pathLabel, repairs, depth + 1);
      }
    }
    if (types.has('array') && !types.has('string')) {
      if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
        const parsed = tryParseJson(trimmed);
        if (parsed.ok && Array.isArray(parsed.value)) {
          repairs.push(`${pathLabel}: parsed stringified JSON array`);
          return repairValue(parsed.value, schema, root, pathLabel, repairs, depth + 1);
        }
      }
      // Scalar string -> 1-element array
      if (trimmed.length > 0) {
        repairs.push(`${pathLabel}: wrapped scalar string in array`);
        return repairValue([value], schema, root, pathLabel, repairs, depth + 1);
      }
    }
    if (types.has('boolean') && !types.has('string')) {
      const lower = trimmed.toLowerCase();
      if (lower === 'true' || lower === 'false') {
        repairs.push(`${pathLabel}: coerced string "${value}" to boolean`);
        return lower === 'true';
      }
    }
    if ((types.has('integer') || types.has('number')) && !types.has('string')) {
      const parsed = types.has('integer') && !types.has('number') ? parseSafeInteger(trimmed) : parseSafeNumber(trimmed);
      if (parsed !== undefined) {
        repairs.push(`${pathLabel}: coerced string "${value}" to ${types.has('integer') && !types.has('number') ? 'integer' : 'number'}`);
        return parsed;
      }
    }
    return value;
  }

  // 2. Scalar -> 1-element array when schema expects array (and not object/primitive)
  if (!Array.isArray(value) && types.has('array') && !types.has(typeof value) && !(typeof value === 'number' && types.has('integer'))) {
    repairs.push(`${pathLabel}: wrapped scalar in array`);
    return repairValue([value], schema, root, pathLabel, repairs, depth + 1);
  }

  // 3. Number/boolean -> string when schema strictly expects string
  if ((typeof value === 'number' || typeof value === 'boolean') && types.has('string') && !types.has(typeof value) && !(typeof value === 'number' && types.has('integer'))) {
    repairs.push(`${pathLabel}: coerced ${typeof value} to string`);
    return String(value);
  }

  // 4. Recurse into arrays
  if (Array.isArray(value) && types.has('array')) {
    const itemSchema = Array.isArray(schema.items) ? undefined : schema.items;
    if (!itemSchema && !Array.isArray(schema.items)) return value;
    let changed = false;
    const next = value.map((item, idx) => {
      const targetSchema = Array.isArray(schema.items) ? schema.items[idx] : itemSchema;
      const fixed = repairValue(item, targetSchema, root, `${pathLabel}[${idx}]`, repairs, depth + 1);
      if (fixed !== item) changed = true;
      return fixed;
    });
    return changed ? next : value;
  }

  // 5. Recurse into objects: alias resolution, null/empty-placeholder cleanup, recursive property repair
  if (value && typeof value === 'object' && !Array.isArray(value) && (types.has('object') || schema.properties)) {
    const properties = schema.properties ?? {};
    const required = new Set(schema.required ?? []);
    const propNames = Object.keys(properties);
    const input = value as Record<string, unknown>;
    const out: Record<string, unknown> = {...input};
    let changed = false;

    // 5a. Map unknown keys to declared schema properties via case/alias match
    if (propNames.length > 0) {
      for (const key of Object.keys(input)) {
        if (Object.hasOwn(properties, key)) continue;
        const candidates = new Set<string>([toSnakeCase(key), toCamelCase(key)]);
        const group = ALIAS_LOOKUP.get(key) ?? ALIAS_LOOKUP.get(toSnakeCase(key)) ?? ALIAS_LOOKUP.get(toCamelCase(key));
        if (group) for (const alias of group) candidates.add(alias);
        const target = propNames.find(prop => candidates.has(prop) && !(prop in out));
        if (target) {
          out[target] = out[key];
          delete out[key];
          repairs.push(`${pathLabel ? `${pathLabel}.` : ''}${key} -> ${target}`);
          changed = true;
        }
      }
    }

    // 5b. Clean null / empty-string placeholders on optional fields and recursively repair values
    for (const [key, fieldValue] of Object.entries(out)) {
      const propSchema = properties[key];
      const fieldPath = pathLabel ? `${pathLabel}.${key}` : key;
      if (!propSchema) {
        if (schema.additionalProperties && typeof schema.additionalProperties === 'object') {
          const fixed = repairValue(fieldValue, schema.additionalProperties, root, fieldPath, repairs, depth + 1);
          if (fixed !== fieldValue) {
            out[key] = fixed;
            changed = true;
          }
        }
        continue;
      }
      const propTypes = schemaTypes(propSchema, root);
      const allowsNull = propTypes.has('null') || (propSchema.enum?.includes(null) ?? false);
      if (!required.has(key)) {
        if (fieldValue === null && !allowsNull) {
          delete out[key];
          repairs.push(`${fieldPath}: removed optional null`);
          changed = true;
          continue;
        }
        if (typeof fieldValue === 'string') {
          const trimmed = fieldValue.trim().toLowerCase();
          if ((trimmed === 'null' || trimmed === 'undefined' || trimmed === '') && !propTypes.has('string') && propTypes.size > 0) {
            delete out[key];
            repairs.push(`${fieldPath}: removed optional empty placeholder`);
            changed = true;
            continue;
          }
        }
      }
      const fixed = repairValue(fieldValue, propSchema, root, fieldPath, repairs, depth + 1);
      if (fixed !== fieldValue) {
        out[key] = fixed;
        changed = true;
      }
    }

    return changed ? out : value;
  }

  return value;
}

/** Conservatively repairs tool arguments guided by the tool's JSON Schema. */
export function repairToolInput(schema: unknown, rawArgs: unknown): ToolInputRepairResult {
  const repairs: string[] = [];
  let source: unknown = rawArgs;
  if (typeof source === 'string') {
    const parsed = tryParseJson(source);
    if (parsed.ok && parsed.value && typeof parsed.value === 'object' && !Array.isArray(parsed.value)) {
      source = parsed.value;
      repairs.push('root: parsed stringified JSON arguments');
    }
  }
  if (!source || typeof source !== 'object' || Array.isArray(source)) {
    return {args: (source && typeof source === 'object' ? source : {}) as Record<string, unknown>, repaired: repairs.length > 0, repairs};
  }
  const root = (schema && typeof schema === 'object' ? schema : {}) as JsonSchema;
  const fixed = repairValue(source, root, root, '', repairs, 0);
  const args = (fixed && typeof fixed === 'object' && !Array.isArray(fixed) ? fixed : source) as Record<string, unknown>;
  return {args, repaired: repairs.length > 0, repairs};
}

/** Formats a concise self-correcting note appended to a tool result when arguments were auto-repaired. */
export function formatToolRepairNote(toolName: string, repairs: readonly string[]): string {
  if (!repairs.length) return '';
  return `<tool-repair tool="${toolName}">Auto-repaired arguments (${repairs.slice(0, 6).join('; ')}). Pass matching JSON types directly next time.</tool-repair>`;
}

/** Runs schema-guided repair, tool-specific `prepareArguments`, and AJV validation (`validateToolArguments`). */
export function validateAndCoerceToolArgs(tool: AgentTool<any>, rawArgs: unknown, toolCallId = 'call'): {args: Record<string, unknown>; repaired: boolean; repairs: string[]} {
  const repaired = repairToolInput(tool.parameters, rawArgs);
  const prepared = tool.prepareArguments ? tool.prepareArguments(repaired.args) : repaired.args;
  const validated = validateToolArguments(tool as never, {type: 'toolCall', id: toolCallId, name: tool.name, arguments: prepared} as never) as Record<string, unknown>;
  return {args: validated, repaired: repaired.repaired, repairs: repaired.repairs};
}
