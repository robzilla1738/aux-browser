import {CallToolResultSchema} from '@modelcontextprotocol/sdk/types.js';
import {z} from 'zod';
import channels from './channels.mjs';
import context from './context.mjs';
import sessions from './sessions.mjs';
import {
  customModelSchema, mcpServerNameSchema, mcpServerSettingsSchema, modelSelectionSchema,
  providerApis, sessionPermissionModeSchema, settingsSchema, settingsSetInputSchema,
} from './settings.mjs';

const string = z.string(), text = string.min(1), label = string.optional(), id = text.optional();
const bool = z.boolean(), flag = bool.optional(), number = z.number(), positive = z.int().positive();
const uuid = z.uuid(), dictionary = schema => z.record(string, schema);
const version = string.regex(/^[0-9A-Za-z][0-9A-Za-z._-]*$/);
const agentRuntimeStatusSchema = z.discriminatedUnion('installed', [
  z.object({installed: z.literal(true), version, latestVersion: version.nullable(), updateAvailable: bool}),
  z.object({installed: z.literal(false), version: z.null()}),
]);
const skill = z.object({
  name: text, description: text, body: text, enabled: bool.default(true),
  keywords: z.array(text).default([]), urlPatterns: z.array(text).default([]),
});
const skillPath = z.object({skillPath: text});
const deviceCodeLookupSchema = z.object({userCode: text.max(32), id: uuid});
const headers = dictionary(text).optional(), compat = dictionary(z.unknown()).optional();
const price = z.object({input: number, output: number, cacheRead: number, cacheWrite: number});
const billing = price.partial().extend({
  tiers: z.array(z.object({inputTokensAbove: number, ...price.shape})).optional(),
});
const api = z.enum(providerApis).optional(), baseUrl = z.url().optional();
const options = {
  reasoning: flag, thinkingLevelMap: dictionary(string.nullable()).optional(),
  input: z.array(z.enum(['text', 'image'])).optional(), cost: billing.optional(),
  contextWindow: positive.optional(), maxTokens: positive.optional(), headers, compat,
};
const customProviderConfigSchema = z.object({
  name: id, baseUrl, apiKey: id, api, headers, compat, authHeader: flag,
  models: z.array(z.object({id: text, name: id, api, baseUrl, ...options}).catchall(z.unknown())).min(1),
  modelOverrides: dictionary(z.object({name: id, ...options}).catchall(z.unknown())).optional(),
}).catchall(z.unknown());
const lassoTransformInputSchema = z.object({
  selection: z.object({
    text, selectionKind: z.enum(['text', 'region']), sourceKind: z.enum(['document', 'input', 'textarea', 'contenteditable', 'region']),
    code: z.object({kind: z.enum(['react', 'html']), codexPrompt: text}).optional(),
    previewImage: label, elementSummary: label,
    elements: z.array(z.object({selector: text, tagName: text, role: label, text: label, alt: label, src: label, href: label})).optional(),
  }),
  messages: z.array(z.object({role: z.enum(['user', 'assistant']), content: string})).min(1),
});
const draft = z.enum([
  'calendar-draft', 'calendar-event-draft', 'gmail-draft', 'imessage-draft', 'linkedin-draft',
  'linkedin-message-draft', 'linkedin-post', 'linkedin-post-draft', 'skill-draft', 'slack-draft',
  'slack-message-draft', 'tweet', 'tweet-draft', 'x-post', 'x-post-draft', 'x-tweet', 'x-tweet-draft',
]);

const declarations = {
  ...channels, ...context, ...sessions,
  CallToolResultSchema,
  accountContextFileSchema: z.enum(['AGENTS.md', 'SOUL.md']),
  accountModeSchema: z.enum(['local', 'cloud']),
  accountProviderSchema: z.enum(['google', 'email', 'anonymous']),
  actionConfirmationRequestSchema: z.object({
    title: string, message: string, artifact: z.union([
      z.object({type: z.literal('screenshot'), path: string, alt: label, caption: label}),
      z.object({type: draft, data: dictionary(z.json())}),
    ]),
  }),
  agentRuntimeJobSchema: z.discriminatedUnion('state', [
    z.object({state: z.literal('idle')}),
    z.object({state: z.literal('running'), phase: z.enum(['metadata', 'downloading', 'extracting', 'verifying', 'replacing']),
      percent: z.int().min(0).max(100)}),
    z.object({state: z.literal('succeeded'), status: agentRuntimeStatusSchema}),
    z.object({state: z.literal('failed'), error: text.max(500)}),
  ]),
  agentRuntimeStatusSchema,
  aiGatewayProviderIdSchema: string,
  analyticsPropertiesSchema: dictionary(z.union([string, number, bool, z.null()])).default({}),
  copySkillForCustomizationInputSchema: skillPath,
  createSkillInputSchema: skill,
  customModelSchema, customProviderConfigSchema,
  customProviderModelDiscoveryInputSchema: z.object({preset: z.enum(['ollama', 'lm-studio']), baseUrl}),
  customProvidersConfigSchema: z.object({providers: z.record(text, customProviderConfigSchema)}),
  deleteSkillInputSchema: skillPath,
  detectPasswordManagersInputSchema: z.object({currentProfilePath: label}),
  developerSkillTargetIdSchema: z.enum(['codex', 'claude-code', 'cursor', 'opencode', 'general']),
  deviceCodeDecisionSchema: deviceCodeLookupSchema.extend({expectedAccountId: uuid, decision: z.enum(['approve', 'deny'])}),
  deviceCodeLookupSchema, lassoTransformInputSchema,
  mcpServerNameSchema, mcpServerSettingsSchema, modelSelectionSchema,
  optionalPermissionConfigSchema: z.unknown(),
  reportFeedbackInputSchema: z.object({auxComponentVersion: text.max(100).optional(), comment: string.max(4000).optional()}),
  serverInput: z.object({name: mcpServerNameSchema}),
  sessionPermissionModeSchema,
  setCredentialInputSchema: z.object({
    providerId: text, credential: z.object({type: z.literal('api_key'), key: text, accountId: id, gatewayId: id}),
  }),
  settingsSchema, settingsSetInputSchema,
  signOutStrategySchema: z.enum(['keep_local_data', 'discard_local_data', 'reset_local_account']),
  skillAgentSchema: z.enum(['aux', 'aux-code']),
  uiManagedCustomProviderIdSchema: text,
  updateSkillInputSchema: skill.extend(skillPath.shape),
};

// Current sidebar glyphs and the legacy identifiers accepted in saved Projects
// are distinct sets. Callers must supply the existing identifier vocabulary.
export function boundContracts(projectIcons) {
  const projectSchema = z.object({
    id: string, name: string, icon: z.enum(projectIcons),
    color: z.enum(['mono', 'red', 'orange', 'amber', 'yellow', 'lime', 'green', 'emerald',
      'cyan', 'sky', 'blue', 'indigo', 'violet', 'fuchsia', 'pink', 'slate']),
    workspacePath: string, lastActiveAt: z.unknown().optional(), archivedAt: z.unknown().optional(),
    createdAt: z.unknown(), updatedAt: z.unknown(),
  });
  const contracts = {...declarations, projectSchema};
  return Object.fromEntries(Object.keys(contracts).sort().map(name => [name, z.toJSONSchema(contracts[name])]));
}
