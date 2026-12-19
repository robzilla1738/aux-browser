import {z} from 'zod';
import {THINKING_ORDER} from '../../../shared/thinking-level.ts';

// Input to the settings file, the values returned to clients and the subset
// accepted by settings.set have different optional fields and defaults.
const string = z.string(), text = string.min(1), number = z.number(), int = z.int(), bool = z.boolean();
const on = bool.default(true), off = bool.default(false), strings = z.array(string);
const blank = max => string.max(max).default('');
const dictionary = schema => z.record(string, schema);
const section = fields => z.object(fields).prefault({});
const list = schema => z.array(schema).prefault([]);
const price = {input: number, output: number, cacheRead: number, cacheWrite: number};
const thinking = z.enum(THINKING_ORDER);
export const providerApis = ['openai-completions', 'mistral-conversations', 'openai-responses', 'azure-openai-responses',
  'openai-codex-responses', 'anthropic-messages', 'bedrock-converse-stream', 'google-generative-ai', 'google-vertex'];
export const customModelSchema = z.object({
  id: string, name: string, api: z.enum([...providerApis, 'google-gemini-cli']), provider: string, reasoning: bool,
  contextWindow: number, maxTokens: number, baseUrl: string,
  thinkingLevelMap: z.partialRecord(thinking, string.nullable()).optional(),
  input: z.array(z.enum(['text', 'image'])),
  cost: z.object({...price, tiers: z.array(z.object({inputTokensAbove: number, ...price})).optional()}),
  headers: dictionary(string).optional(), compat: dictionary(z.unknown()).optional(),
});
export const modelSelectionSchema = z.object({provider: z.unknown(), modelId: text, thinkingLevel: thinking, fastMode: bool});
export const sessionPermissionModeSchema = z.enum(['read-only', 'guard', 'full-access']);
const category = z.enum(['fast', 'standard', 'deep', 'visual']);
const selection = modelSelectionSchema.extend({fastMode: off});
const defaultModel = {provider: 'aux', modelId: 'gpt-6-luna', thinkingLevel: 'medium', fastMode: false};

const match = z.union([
  z.object({$: z.literal('eq'), value: z.union([string, number, bool, z.null()])}),
  z.object({$: z.literal('regex'), value: string}),
]);
const rules = list(z.discriminatedUnion('type', [
  z.object({
    type: z.literal('tool'), tool: string.describe('Match a tool ID exactly or with a glob such as `mcp__*`.'),
    args: dictionary(match).optional().describe('To match specific arguments, name each input field and its expected value.'),
  }),
  z.object({type: z.literal('browser'), action: z.enum(['read', 'modify', 'download']), url: string.optional().describe('Optional URL glob.')}),
  z.object({type: z.literal('network'), url: string.describe('URL or domain glob.')}),
]));
const outside = z.enum(['deny', 'ask']).default('ask');
const permission = section({
  rules: section({allow: rules, approved: rules, deny: rules, ask: rules, default: z.enum(['allow', 'deny', 'ask']).default('allow')}),
  files: section({readableRoots: list(string), writableRoots: list(string), outsideRead: outside, outsideWrite: outside}),
  sandbox: section({enabled: on}),
});

export const mcpServerNameSchema = text.max(32).regex(/^[A-Za-z0-9_-]+$/);
export const mcpServerSettingsSchema = z.union([
  z.object({enabled: on, transport: z.literal('stdio'), command: text, args: strings, env: dictionary(string)}),
  z.object({enabled: on, transport: z.literal('streamable-http'), url: string, auth: z.discriminatedUnion('type', [
    z.object({type: z.literal('auto'), clientId: text.optional()}),
    z.object({type: z.literal('none')}),
    z.object({type: z.literal('headers'), headers: dictionary(string)}),
  ])}),
]);
const inventory = z.object({
  tools: z.array(z.object({
    name: string, title: string.optional(), description: string.optional(),
    inputSchema: z.object({
      type: z.literal('object'), properties: dictionary(z.unknown()).optional(), required: strings.optional(),
    }).catchall(z.unknown()),
  })),
  refreshedAt: z.iso.datetime(),
});
const mcp = section({
  toolInventoryMigrationVersion: z.union([z.literal(0), z.literal(1)]).default(1),
  servers: z.record(mcpServerNameSchema, mcpServerSettingsSchema).prefault({}),
  inventories: z.record(mcpServerNameSchema, inventory).prefault({}),
});

// IDs in saved settings include the selection type. The extension uses local
// IDs in its defaults (agent-extension/src/settings/pages/lasso.ts).
const shortcut = (type, actionId, icon, name, prompt) => ({
  id: type + '-' + actionId, icon, type, name, color: 'mono',
  action: prompt ? {type: 'prompt', prompt} : {type: 'copy'},
});
const shortcuts = [
  shortcut('text-selection', 'summarize', 'summary', 'Summarize', 'Summarize this text:\n{text}'),
  shortcut('text-selection', 'translate', 'translate', 'Translate', 'Translate this text to English:\n{text}'),
  shortcut('lasso', 'copy-code', 'terminal', 'Copy code'),
  shortcut('lasso', 'search-image', 'image', 'Search image', 'What is this image about?\n{image}'),
];
const lasso = section({
  enabled: bool.optional(), textSelectionEnabled: on, lassoSelectionEnabled: on,
  hotkey: z.enum(['Alt', 'Shift', 'Control', 'Meta']).default('Alt'),
  shortcuts: z.array(z.object({
    id: text, icon: text, color: string.optional(), type: z.enum(['text-selection', 'lasso']), name: text,
    action: z.discriminatedUnion('type', [
      z.object({type: z.literal('prompt'), prompt: text}),
      z.object({type: z.literal('open-url'), href: text}),
      z.object({type: z.literal('copy')}),
    ]),
  })).default(shortcuts),
});

const experimental = section({
  syncApiKeys: on, sync: off, syncPreferencesVersion: z.literal(1).optional(),
  syncChats: on, syncMemory: on, syncSpaces: on, syncSettings: on, kakaotalk: off, onboarding: off,
  format: string.optional(), auxCode: bool.optional(), computerUse: on, computerUseApps: on,
  computerUseAllowedApps: z.array(z.object({chat: string, bundleId: string, app: string})).max(500).default([]),
  computerUseBringForward: off, computerUseAnimate: on, keepAwakeWhileAgentsWork: on, compactionLimits: off,
  promptSet: z.enum(['aux', 'supplied']).optional(), promptSuggestions: off,
});
const paymentUse = section({
  enabled: off, beforePaying: z.enum(['ask', 'auto-under', 'never']).default('ask'),
  autoApproveUnderUsd: number.nonnegative().default(50),
  cards: list(z.object({id: text, brand: text, last4: string.regex(/^\d{4}$/), label: blank(80), expires: blank(7)})),
  cardPrefs: dictionary(section({enabled: on, usageNote: blank(2000)})).prefault({}),
  defaultCardId: string.nullable().default(null),
  spendingLimit: section({
    enabled: off, period: z.enum(['monthly', 'daily']).default('monthly'),
    amountUsd: number.nonnegative().nullable().default(null), onReached: z.enum(['ask', 'block']).default('ask'),
  }),
  connectors: section({stripe: off, shopify: off}),
});
const communication = section({
  enabled: off, beforeSending: z.enum(['ask', 'auto']).default('ask'),
  apps: section({gmail: on, imessage: on, slack: on, linkedin: on, x: on, discord: on, telegram: on, whatsapp: on}),
  watchReplies: section({enabled: off, duration: z.enum(['24h', '3d', '7d', 'until-off']).default('3d')}),
  matchTone: section({enabled: off, customInstructions: blank(2000)}),
  identities: section({
    agentPhone: section({enabled: off, number: blank(32)}),
    agentMail: section({enabled: off, address: blank(254), forwardReplies: on}),
  }),
});
const behavior = z.enum(['observe', 'do_not_observe']);
const contextSettings = model => section({
  enabled: off, pausedUntil: number.nullable().default(null),
  rules: z.array(z.discriminatedUnion('scope', [
    z.object({scope: z.literal('app'), behavior, bundleId: text}),
    z.object({scope: z.literal('url'), behavior, urlDomain: text}),
  ])).default([]),
  retentionDays: int.min(1).max(30).default(14), captureTypedText: on, screenOcr: on, summaryModel: model.optional(),
});
const disabled = z.array(text.max(64)).max(500).optional();
const compaction = {
  enabled: on, reserveTokens: number.optional(), keepRecentTokens: number.optional(),
  thresholdPercent: int.min(50).max(95).default(85), modelThresholdTokens: dictionary(int.positive()).default({}),
};
const description = 'Settings stored by the local Aux service.';
const disk = {
  externalPasswordManagers: z.array(z.object({
    connectionId: z.uuid(), provider: z.enum(['1password', 'apple-passwords', 'bitwarden', 'dashlane', 'lastpass', 'nordpass', 'proton-pass']),
  })).default([]),
  compaction: section({...compaction, background: on}),
  retry: section({enabled: on, maxRetries: number.default(10), baseDelayMs: number.default(2000), maxDelayMs: number.default(60_000)}),
  customModels: list(customModelSchema), defaultModel: selection.prefault(defaultModel),
  defaultPermissionMode: sessionPermissionModeSchema.default('guard'), cli: section({ephemeral: on}),
  imageGenerationModel: z.object({provider: text, modelId: text}).nullable().prefault(null),
  modelCategories: z.partialRecord(category, selection).default({}),
  auxModelCatalog: section({added: list(text), removed: list(text)}),
  autoChatTitles: on, followUpBehavior: z.enum(['queue', 'steer']).default('queue'),
  sidepanelSessionOnTabChange: z.enum(['new-session', 'keep-session']).default('new-session'),
  sidebarRecentChatLimit: z.enum(['3', '5', '10']).default('3'),
  analytics: section({enabled: on}), experimental, paymentUse, communication,
  remix: section({
    enabled: on,
    scripts: z.array(z.object({host: text.max(253), source: string.max(1_000_000), allFrames: off})).max(1000).default([]),
  }),
  lasso,
  memory: section({enabled: on, episodicRetentionDays: number.default(0), dreamingMinHours: number.default(24),
    dreamingMinSessions: number.default(5), nightly: off, nightlyHour: int.min(0).max(23).default(3),
    model: z.enum(['auto', 'quick', 'default']).default('auto')}),
  contextAwareness: contextSettings(selection), agentTabs: section({closeAfterIdleMinutes: int.min(5).max(1440).default(15)}),
  customAgents: z.strictObject({agentsOff: disabled, commandsOff: disabled}).optional(),
  agentTaskNotifications: section({needsAttention: on, taskCompletions: on, routineCompletions: on}),
  completionSound: z.object({enabled: on, customFileName: text.max(255).optional()}).prefault({enabled: true}),
  timezone: string.optional(), routineDeviceId: string.optional(), permission, mcp,
};
const input = section(disk).describe(description);
const defaults = input.parse({});
const {promptSuggestions, ...initial} = defaults.experimental;
defaults.experimental = {...initial, format: 'aux.experimental.v3', auxCode: false, promptSuggestions};
// Keep the property order of existing settings files when serializing.
defaults.lasso.shortcuts = shortcuts.map(({id, icon, color, type, name, action}) => ({id, icon, color, type, name, action}));
const schema = z.toJSONSchema(input, {io: 'input'});
const disabledNames = schema.properties.customAgents.properties;
for (const [name, {type, maxItems, items}] of Object.entries(disabledNames))
  disabledNames[name] = {type, maxItems, items};
export default {schema, defaults};

// Older clients consume the normalized form. Keep explicit compatibility
// fields here, and the current runtime additions in src/schemas/bound.ts.
export const settingsSchema = z.object(disk).omit({autoChatTitles: true, customAgents: true}).extend({
  compaction: z.object(compaction), defaultModel: modelSelectionSchema,
  modelCategories: z.partialRecord(category, modelSelectionSchema).default({}),
  experimental: z.unknown(), lasso: z.unknown(), permission: permission.optional(),
  contextAwareness: contextSettings(modelSelectionSchema),
}).optional().describe(description);
const writable = {
  timezone: string, compaction: z.object({...compaction, background: bool.optional()}),
  retry: disk.retry, customModels: disk.customModels, defaultModel: modelSelectionSchema,
  defaultPermissionMode: sessionPermissionModeSchema, cli: disk.cli, imageGenerationModel: disk.imageGenerationModel,
  modelCategories: z.partialRecord(category, modelSelectionSchema), autoChatTitles: bool,
  followUpBehavior: disk.followUpBehavior, sidepanelSessionOnTabChange: disk.sidepanelSessionOnTabChange,
  sidebarRecentChatLimit: disk.sidebarRecentChatLimit, analytics: disk.analytics, experimental: z.unknown(),
  paymentUse, communication, remix: disk.remix, lasso: z.unknown(), memory: disk.memory,
  contextAwareness: contextSettings(modelSelectionSchema),
  agentTabs: disk.agentTabs, agentTaskNotifications: disk.agentTaskNotifications, completionSound: disk.completionSound,
  permission: permission.optional(),
};
export const settingsSetInputSchema = z.discriminatedUnion('key', Object.entries(writable).map(([key, value]) =>
  z.object({key: z.literal(key), value})));
