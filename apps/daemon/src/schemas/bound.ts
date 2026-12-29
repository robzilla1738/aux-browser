/* Aux's stored and wire contracts. JSON Schema records the data shapes. This module adds the
 * runtime checks for cross-field rules, dates and compatibility with existing records. */
import {z} from 'zod';
import {THINKING_ORDER} from '../../../shared/thinking-level.ts';
import {githubRoutineRule} from '../services/github-routine-rule.ts';
import recorded from './bound-schemas.json' with {type: 'json'};
import {isRetiredModelChoice} from '../models/selection.ts';
import {isAllowedMcpUrl} from '../mcp/url.ts';
import settingsRecord from './settings-schema.json' with {type: 'json'};
import catalogData from '../models/catalog-data.json' with {type: 'json'};

const made = new Map<string, z.ZodType>();
const thinkingLevel = z.enum(THINKING_ORDER as [string, ...string[]]);
const codeWriter = z.object({provider: z.string().min(1).max(200), modelId: z.string().min(1).max(512), thinkingLevel: thinkingLevel.optional()}).strict().nullable();
/** A chat's coding shortcuts the person changed (Settings › Shortcuts; the extension's chat/keys/keymap.ts): an action
 * to its keys as written, empty for none. An action left out keeps its default. */
const CODING_SHORTCUTS_JSON = {type: 'object', propertyNames: {type: 'string', pattern: '^[a-z][a-z-]{0,39}$'}, additionalProperties: {type: 'string', maxLength: 96}};
const threadLifecycleSetting = z.object({
  autoSettleOnPrMerge: z.boolean(),
  autoSettleIdleDays: z.number().int().min(1).max(365).nullable(),
}).strict();
export const BOUND_SCHEMA_NAMES: readonly string[] = Object.keys(recorded);
// An ordinary form action has a title and a message. A draft or screenshot, when supplied,
// still has to pass the full artifact contract. The preview cannot authorize the action.
export const actionPreviewRequired = ['title', 'message'];
let actionPreview: z.ZodType | undefined;
export function parseActionPreview(input: unknown): {message: string} {
  actionPreview ??= fromRecorded({...recorded.actionConfirmationRequestSchema, required: actionPreviewRequired});
  const result = actionPreview.safeParse(input);
  if (!result.success) throw Error('Provide a title and a message describing the exact action. Omit artifact for a form or button. A screenshot requires a path, and a draft requires a supported type and data. The action still needs confirmation.');
  return result.data as {message: string};
}

/** The validator for a bound schema, by the name the specs use (`projectSchema`, `channelPolicySchema` …). */
export function boundSchema(name: string): z.ZodType {
  let schema = made.get(name);
  if (!schema) {
    const source = (recorded as Record<string, unknown>)[name];
    if (!source) throw Error(`No recorded schema named ${name}`);
    schema = name === 'projectSchema' ? projectSchema(source) : fromRecorded(source);
    if (name === 'routineSchema' && schema instanceof z.ZodObject && schema.shape.metadata instanceof z.ZodObject) {
      const routinePlaybookLink = z.object({
        playbookId: z.string().min(1),
        params: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).optional(),
        selfHeal: z.boolean().optional(),
      });
      const routineTriggers = z.object({
        webhook: z.object({enabled: z.boolean(), secret: z.string().nullable()}).optional(),
        fileWatch: z.object({enabled: z.boolean(), cwd: z.string(), patterns: z.array(z.string()), debounceMs: z.number()}).nullable().optional(),
        gitEvent: z.object({enabled: z.boolean(), cwd: z.string(), events: z.array(z.enum(['commit', 'branch', 'merge'])), pollIntervalMs: z.number()}).nullable().optional(),
        channelDelivery: z.object({
          enabled: z.boolean(),
          connectionId: z.string(),
          transportThreadId: z.string(),
          transportChannelId: z.string().optional(),
          platform: z.enum(['slack', 'telegram', 'discord']).optional(),
        }).nullable().optional(),
      });
      schema = schema.extend({metadata: schema.shape.metadata.extend({
        spaceId: z.string().min(1).optional(),
        lastSkip: z.object({at: z.string(), reason: z.enum(['archived', 'missing', 'unavailable', 'failed'])}).optional(),
        githubTrigger: githubRoutineRule.optional(),
        playbook: routinePlaybookLink.optional(),
        triggers: routineTriggers.optional(),
      })});
    }
    if (name === 'settingsSetInputSchema')
      schema = z.union([
        schema,
        z.object({key: z.literal('codeWritingModel'), value: codeWriter}),
        z.object({key: z.literal('stripAiCoAuthoredBy'), value: z.boolean()}),
        z.object({key: z.literal('threadLifecycle'), value: threadLifecycleSetting}),
        z.object({key: z.literal('codingShortcuts'), value: fromRecorded(CODING_SHORTCUTS_JSON)}),
      ]);
    // ── Per-chat MCP servers & provider options: begin ──
    // `mcpOff`: the servers a chat leaves out, its own choice over its Project's; null or absent follows the Project.
    // `serviceTier`, `temperature`, `reasoningSummary`, `webSearch`: per-chat provider options.
    const chatRuntimeExtensions = {
      deskContext: z.uuid().optional(),
      mcpOff: z.array(mcpServerNameSchema).max(500).nullable().optional(),
      serviceTier: z.enum(['auto', 'default', 'priority', 'flex']).nullable().optional(),
      temperature: z.number().min(0).max(2).nullable().optional(),
      reasoningSummary: z.enum(['auto', 'concise', 'detailed', 'off']).nullable().optional(),
      webSearch: z.boolean().nullable().optional(),
    };
    if ((name === 'sessionRuntimeConfigSchema' || name === 'sessionRuntimeConfigPatchSchema') && schema instanceof z.ZodObject)
      schema = schema.extend(chatRuntimeExtensions);
    // A new chat is made with its choice too (sessions.create, createAndPrompt, compare: all on createSessionInputSchema).
    if (name === 'createSessionInputSchema' && schema instanceof z.ZodObject) {
      const field = schema.shape.runtimeConfig, made = field instanceof z.ZodOptional ? field.unwrap() : field;
      if (made instanceof z.ZodObject) schema = schema.extend({runtimeConfig: made.extend(chatRuntimeExtensions).optional()});
    }
    // ── Per-chat MCP servers & provider options: end ──
    schema = TRIMMED[name] ? trimmed(schema, TRIMMED[name]) : schema;
    made.set(name, schema = RULES[name] ? RULES[name](schema) : schema);
  }
  return schema;
}

/** Fields today's schemas trim before checking, which JSON Schema cannot show (a blank routine name is refused by
 * the schema: procedure-runs.json, routines). */
const TRIMMED: Record<string, readonly string[]> = {routineCreateSchema: ['name', 'prompt'], routineUpdateSchema: ['name', 'prompt']};
const isSecureMcpUrl = (value: unknown) => typeof value === 'string' && URL.canParse(value) && isAllowedMcpUrl(new URL(value));
/** Rules today's schemas check that JSON Schema cannot show; the JSON Schema itself is unchanged. */
const RULES: Record<string, (schema: z.ZodType) => z.ZodType> = {
  mcpServerSettingsSchema: schema => schema.refine(server => (server as {transport?: unknown}).transport !== 'streamable-http' || isSecureMcpUrl((server as {url?: unknown}).url), {message: 'A remote MCP server must use HTTPS, or HTTP on this Mac or your own network.', path: ['url']}),
};
/** Each named field trimmed before its own check; the schema stays an object, so callers can still `.extend` it. */
const trimmed = (schema: z.ZodType, keys: readonly string[]) => schema instanceof z.ZodObject
  ? schema.extend(Object.fromEntries(keys.filter(key => key in schema.shape).map(key => [key, z.preprocess(value => typeof value === 'string' ? value.trim() : value, schema.shape[key] as z.ZodType)])))
  : schema;

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
type Json = {[key: string]: unknown};
const FORMATS: Record<string, () => z.ZodType> = {email: () => z.email(), uuid: () => z.uuid(), uri: () => z.url(), 'date-time': () => z.iso.datetime(), date: () => z.iso.date()};
const HANDLED = new Set(['$schema', 'type', 'properties', 'required', 'additionalProperties', 'propertyNames', 'items', 'enum', 'const', 'default', 'description', 'anyOf', 'oneOf', 'minLength',
  'maxLength', 'pattern', 'format', 'minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum', 'minItems', 'maxItems', 'param']);

/** A validator from recorded JSON Schema, for the keywords the recordings use; anything else goes to zod's own
 * converter. An object here drops keys it does not name, as the schemas the recordings were printed from do: a
 * procedure's inputs are checked one after another against the same value, so each must ignore the others' keys. */
export function fromRecorded(source: unknown, options: {strict?: boolean} = {}): z.ZodType {
  const node = source as Json;
  if (typeof source !== 'object' || source === null || Object.keys(node).some(key => !HANDLED.has(key))) return z.fromJSONSchema(source as never);
  let schema = build(node, options);
  if (node.param !== undefined) schema = schema.meta({param: node.param} as never);
  if (typeof node.description === 'string') schema = schema.describe(node.description);
  return 'default' in node ? schema.default(node.default as never) : schema;
}

/** `strict`: an object with `additionalProperties: false` refuses other keys (the bridge's commands) instead of dropping them. */
function build(node: Json, options: {strict?: boolean} = {}): z.ZodType {
  const recorded = (inner: unknown) => fromRecorded(inner, options);
  const alternatives = (node.oneOf ?? node.anyOf) as Json[] | undefined;
  if (alternatives) {
    // Every option fixing the same key to a constant: a union told apart by that key, so a wrong value is reported against the option it names.
    const key = node.oneOf ? Object.keys((alternatives[0]?.properties ?? {}) as Json).find(name => alternatives.every(option => ((option.properties as Json | undefined)?.[name] as Json | undefined)?.const !== undefined)) : undefined;
    const choices = alternatives.map(recorded);
    return key ? z.discriminatedUnion(key, choices as never) : z.union(choices as never);
  }
  if ('const' in node) return z.literal(node.const as never);
  if (Array.isArray(node.enum)) return node.enum.every(value => typeof value === 'string') ? z.enum(node.enum as [string, ...string[]]) : z.union(node.enum.map(value => z.literal(value as never)) as never);
  if (Array.isArray(node.type)) return z.union(node.type.map(type => build({...node, type}, options)) as never);
  switch (node.type) {
    case 'string': {
      let text = typeof node.format === 'string' && FORMATS[node.format] ? FORMATS[node.format]!() as z.ZodString : z.string();
      if (typeof node.minLength === 'number') text = text.min(node.minLength);
      if (typeof node.maxLength === 'number') text = text.max(node.maxLength);
      if (typeof node.pattern === 'string' && !node.format) text = text.regex(new RegExp(node.pattern));
      // zod writes `startsWith(prefix)` as format `starts_with` with the pattern `^<prefix>.*` (a Slack token's `xoxb-`).
      if (node.format === 'starts_with' && typeof node.pattern === 'string') text = text.startsWith(node.pattern.replace(/^\^/, '').replace(/\.\*$/, '').replace(/\\(.)/g, '$1'));
      return text;
    }
    case 'integer': case 'number': {
      let number = node.type === 'integer' ? z.number().int() : z.number();
      if (typeof node.minimum === 'number') number = number.min(node.minimum);
      if (typeof node.maximum === 'number' && node.maximum !== Number.MAX_SAFE_INTEGER) number = number.max(node.maximum);
      if (typeof node.exclusiveMinimum === 'number') number = number.gt(node.exclusiveMinimum);
      if (typeof node.exclusiveMaximum === 'number') number = number.lt(node.exclusiveMaximum);
      return number;
    }
    case 'boolean': return z.boolean();
    case 'null': return z.null();
    case 'array': {
      let list = z.array(node.items ? recorded(node.items) : z.unknown());
      if (typeof node.minItems === 'number') list = list.min(node.minItems);
      if (typeof node.maxItems === 'number') list = list.max(node.maxItems);
      return list;
    }
    case 'object': {
      const properties = (node.properties ?? {}) as Record<string, Json>, required = new Set(Array.isArray(node.required) ? node.required as string[] : []);
      if (node.propertyNames || (isRecord(node.additionalProperties) && !Object.keys(properties).length))
{
        // A map whose keys come from a fixed list need not have them all.
        const keys = node.propertyNames ? recorded(node.propertyNames) as z.ZodString : z.string(), values = isRecord(node.additionalProperties) ? recorded(node.additionalProperties) : z.unknown();
        return Array.isArray((node.propertyNames as Json | undefined)?.enum) ? z.partialRecord(keys, values) : z.record(keys, values);
      }
      // A model selection's missing `fastMode` is taken as false: the CLI and older clients send a selection without it (the
      // first switch trial). The recordings are zod's output form, which shows the field as required.
      const selection = ['provider', 'modelId', 'thinkingLevel', 'fastMode'].every(key => key in properties);
      const shape = Object.fromEntries(Object.entries(properties).map(([key, property]) => {
        const built = recorded(property), field = selection && key === 'fastMode' ? z.preprocess(value => value ?? false, built) : built;
        // Required only where the recording says so: a field with a default that is not required still fills its default.
        return [key, required.has(key) ? field : field.optional()];
      }));
      return isRecord(node.additionalProperties) ? z.object(shape).catchall(recorded(node.additionalProperties)) : node.additionalProperties === false && options.strict ? z.strictObject(shape)
        : node.additionalProperties === false || node.additionalProperties === undefined ? z.object(shape) : z.looseObject(shape);
    }
    default: return z.unknown();
  }
}

/** A Project's times travel as dates inside the daemon (Aux's Project store hands the schema Date objects); JSON
 * Schema can only say "string", so the four time fields are made dates here. */
function projectSchema(source: unknown): z.ZodType {
  const base = fromRecorded(source) as z.ZodObject;
  const times = Object.fromEntries(['lastActiveAt', 'archivedAt', 'createdAt', 'updatedAt'].filter(key => key in base.shape)
    .map(key => [key, (base.shape[key] as z.ZodType).isOptional() ? z.coerce.date().optional() : z.coerce.date()]));
  return base.extend({...times, additionalFolders: z.array(z.string()).optional()});
}

export const RETIRED_HOSTED_DEFAULT = {from: 'kimi-k2.7-code', to: 'gpt-6-luna'} as const;
/** The experimental section's format: a file before it is upgraded once (`tolerantSettings`). */
const EXPERIMENTAL_FORMAT = 'aux.experimental.v3';
const RETIRED_DEFAULTS: Readonly<Record<string, Readonly<Record<string, number>>>> = {compaction: {reserveTokens: 16_384, keepRecentTokens: 20_000}, retry: {maxRetries: 3}};
// D37: labels outside the legacy grammar use hashed secure keys. Zod records discard __proto__.
export const mcpServerNameSchema = z.string().min(1).regex(/^(?!__proto__(?![\s\S]))/, 'This server name is reserved.');

export function tolerantSettings(raw: unknown, {customModel, server, defaultCategories}: {customModel: z.ZodType | (() => z.ZodType); server?: z.ZodType | (() => z.ZodType); defaultCategories?: Record<string, unknown>}): unknown {
  if (!isRecord(raw)) return raw;
  const next = {...raw};
  delete next.modelRoutingPolicy;
  if (isRetiredModelChoice(next.defaultModel)) delete next.defaultModel;
  if (typeof next.completionSound === 'boolean') next.completionSound = {enabled: next.completionSound};
  if (isRecord(next.agentTaskNotifications) && typeof next.agentTaskNotifications.enabled === 'boolean') {
    // Each switch that is absent takes the old value; one that is present keeps its own.
    const {enabled, ...rest} = next.agentTaskNotifications;
    next.agentTaskNotifications = {needsAttention: enabled, taskCompletions: enabled, routineCompletions: enabled, ...rest};
  }
  if (isRecord(next.contextAwareness) && 'excludedDomains' in next.contextAwareness) {
    const {excludedDomains, ...rest} = next.contextAwareness;
    const added = Array.isArray(excludedDomains) ? excludedDomains.filter((domain): domain is string => typeof domain === 'string' && !!domain.trim()).map(urlDomain => ({scope: 'url', behavior: 'do_not_observe', urlDomain})) : [];
    next.contextAwareness = {...rest, ...(added.length || Array.isArray(rest.rules) ? {rules: [...(Array.isArray(rest.rules) ? rest.rules : []), ...added]} : {})};
  }
  if (next.sidebarRecentChatLimit === 'all') next.sidebarRecentChatLimit = '10';
  if (isRecord(next.mcp)) {
    const mcp = {...next.mcp}, servers = isRecord(mcp.servers) ? mcp.servers : {}, kept: Record<string, unknown> = {};
    const entries = Object.entries(servers);
    if (entries.length) {
      const serverSchema = typeof server === 'function' ? server() : server;
      for (const [name, entry] of entries) {
        let candidate = entry;
        if (serverSchema && !serverSchema.safeParse(candidate).success && isRecord(candidate)) {
          if (typeof candidate.url === 'string') {
            const {headers, ...without} = candidate;
            candidate = {...without, transport: 'streamable-http', ...(candidate.auth === undefined ? {auth: isRecord(headers) && Object.keys(headers).length ? {type: 'headers', headers} : {type: 'auto'}} : {})};
          } else if (typeof candidate.command === 'string') candidate = {...candidate, transport: 'stdio'};
        }
        if (mcpServerNameSchema.safeParse(name).success && (!serverSchema || serverSchema.safeParse(candidate).success)) kept[name] = candidate;
      }
    }
    mcp.servers = kept;
    if (mcp.toolInventoryMigrationVersion === undefined) mcp.toolInventoryMigrationVersion = Object.keys(kept).length ? 0 : 1;
    next.mcp = mcp;
  }
  if (isRecord(next.defaultModel) && next.defaultModel.provider === 'aux' && next.defaultModel.modelId === RETIRED_HOSTED_DEFAULT.from) next.defaultModel = {...next.defaultModel, modelId: RETIRED_HOSTED_DEFAULT.to};
  // An override equal to its category's built-in choice is not kept.
  if (isRecord(next.modelCategories) && defaultCategories) {
    next.modelCategories = Object.fromEntries(Object.entries(next.modelCategories).filter(([category, choice]) => !isRetiredModelChoice(choice) && JSON.stringify(sortKeys(choice)) !== JSON.stringify(sortKeys(defaultCategories[category]))));
  }
  const experimental = isRecord(next.experimental) ? next.experimental : {}, upgrading = experimental.format !== EXPERIMENTAL_FORMAT;
  next.experimental = {auxCode: false, ...experimental, ...upgrading ? {computerUse: true, computerUseApps: true} : {}, format: EXPERIMENTAL_FORMAT};
  if (upgrading) for (const [key, retired] of Object.entries(RETIRED_DEFAULTS)) {
    const section = next[key];
    if (isRecord(section)) next[key] = Object.fromEntries(Object.entries(section).filter(([name, value]) => retired[name] !== value));
  }
  // A custom model that no longer validates is dropped, not a reason to refuse the file.
  if (Array.isArray(next.customModels) && next.customModels.length) {
    const modelSchema = typeof customModel === 'function' ? customModel() : customModel;
    next.customModels = next.customModels.filter(model => modelSchema.safeParse(model).success);
  }
  return next;
}
const sortKeys = (value: unknown): unknown => Array.isArray(value) ? value.map(sortKeys) : isRecord(value) ? Object.fromEntries(Object.keys(value).sort().map(key => [key, sortKeys(value[key])])) : value;

type SchemaNode = {type?: unknown; default?: unknown; properties?: Record<string, SchemaNode>};
/** Fills in every default the schema declares, at any depth: a missing object that defaults to `{}` gets its own
 * fields' defaults too, which is how the settings file reads an empty or partial section. */
export function withDefaults(node: SchemaNode, value: unknown): unknown {
  let filled = value === undefined && 'default' in node ? structuredClone(node.default) : value;
  if (node.properties && isRecord(filled)) {
    filled = {...filled};
    for (const [key, property] of Object.entries(node.properties)) {
      const inner = withDefaults(property, (filled as Record<string, unknown>)[key]);
      if (inner !== undefined) (filled as Record<string, unknown>)[key] = inner;
    }
  }
  return filled;
}

const MCP_SERVER_NAME_JSON = {type: 'string', minLength: 1, pattern: '^(?!__proto__(?![\\s\\S]))'};
const GITHUB_INBOX_JSON = {
  type: 'object',
  properties: {
    view: {type: 'string', enum: ['reviews', 'failing', 'issues']},
    projectIds: {type: 'array', maxItems: 20, items: {type: 'string', minLength: 1, maxLength: 96}},
  },
  additionalProperties: false,
};
const CODE_WRITING_MODEL_JSON = {
  anyOf: [
    {
      type: 'object',
      properties: {
        provider: {type: 'string', minLength: 1, maxLength: 200},
        modelId: {type: 'string', minLength: 1, maxLength: 512},
        thinkingLevel: {type: 'string', enum: [...THINKING_ORDER]},
      },
      required: ['provider', 'modelId'],
      additionalProperties: false,
    },
    {type: 'null'},
  ],
};
const THREAD_LIFECYCLE_JSON = {
  type: 'object',
  properties: {
    autoSettleOnPrMerge: {type: 'boolean'},
    autoSettleIdleDays: {anyOf: [{type: 'integer', minimum: 1, maximum: 365}, {type: 'null'}]},
  },
  required: ['autoSettleOnPrMerge', 'autoSettleIdleDays'],
  additionalProperties: false,
};
const PROJECT_MODEL_POLICIES_JSON = {
  type: 'object',
  propertyNames: {type: 'string'},
  additionalProperties: {
    type: 'object',
    properties: {
      preferred: {
        anyOf: [
          {
            type: 'object',
            properties: {
              provider: {type: 'string', minLength: 1, maxLength: 256},
              modelId: {type: 'string', minLength: 1, maxLength: 512},
            },
            required: ['provider', 'modelId'],
            additionalProperties: false,
          },
          {type: 'null'},
        ],
      },
      allowedProviders: {
        type: 'array',
        maxItems: 50,
        items: {type: 'string', minLength: 1, maxLength: 256},
      },
    },
    required: ['preferred', 'allowedProviders'],
    additionalProperties: false,
  },
};

let settings: {schema: z.ZodType; defaults: Record<string, unknown>} | undefined;
/** The settings file's schema and the value an empty file reads as. */
export function settingsSchema() {
  if (settings) return settings;
  const current = structuredClone(settingsRecord.schema);
  Object.assign(current.properties, {githubAccounts: {type: 'object', additionalProperties: {type: 'string', pattern: '^[A-Za-z0-9][A-Za-z0-9-]{0,100}$'}}});
  Object.assign(current.properties, {githubInbox: GITHUB_INBOX_JSON});
  const mcp = current.properties.mcp.properties;
  Object.assign(mcp.servers, {propertyNames: MCP_SERVER_NAME_JSON});
  Object.assign(mcp.inventories, {propertyNames: MCP_SERVER_NAME_JSON});
  const inventory = mcp.inventories.additionalProperties.properties;
  Object.assign(inventory, {appProtocol: {type: 'number', enum: [1]}, catalogVersion: {type: 'number', enum: [1]}});
  Object.assign(inventory.tools.items.properties, {annotations: {type: 'object', properties: {readOnlyHint: {type: 'boolean'}}}, _meta: {type: 'object', properties: {
    ui: {type: 'object', properties: {resourceUri: {}, visibility: {}}},
    'ui/resourceUri': {},
  }}});
  Object.assign(current.properties, {codeWritingModel: CODE_WRITING_MODEL_JSON});
  Object.assign(current.properties, {projectDictation: {type: 'object', additionalProperties: {type: 'array', maxItems: 100,
    items: {type: 'string', minLength: 1, maxLength: 80}}}});
  Object.assign(current.properties, {projectModelPolicies: PROJECT_MODEL_POLICIES_JSON});
  Object.assign(current.properties, {projectWorkspaces: {type: 'object', additionalProperties: {type: 'string', enum: ['local', 'worktree']}}});
  // Per-Project MCP servers: the servers each Project's chats leave out; none listed, all of them.
  Object.assign(current.properties, {projectMcpOff: {type: 'object', additionalProperties: {type: 'array', maxItems: 500, items: MCP_SERVER_NAME_JSON}}});
  Object.assign(current.properties, {stripAiCoAuthoredBy: {type: 'boolean'}});
  Object.assign(current.properties, {threadLifecycle: THREAD_LIFECYCLE_JSON});
  Object.assign(current.properties, {codingShortcuts: CODING_SHORTCUTS_JSON});
  const strict = fromRecorded(current);
  const customModel = () => boundSchema('customModelSchema'), server = () => boundSchema('mcpServerSettingsSchema');
  const defaultCategories = (catalogData as {DEFAULT_MODEL_CATEGORIES: Record<string, unknown>}).DEFAULT_MODEL_CATEGORIES;
  const schema = z.preprocess(raw => withDefaults(current as SchemaNode, tolerantSettings(raw, {customModel, server, defaultCategories})), strict);
  return settings = {schema, defaults: schema.parse({}) as Record<string, unknown>};
}
export const RECORDED_SETTINGS_DEFAULTS: unknown = settingsRecord.defaults;
