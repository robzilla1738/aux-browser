import {BROWSER_CALLS, BROWSER_METHODS, BROWSER_SETTINGS, isStored, type BrowserSetting} from '../../../shared/browser-settings.ts';
import {THINKING_ORDER} from '../../../shared/thinking-level.ts';
import type {ChatSpace} from '../chat-space.ts';
import {PROCEDURES} from '../contract/table.gen.ts';
import {DEFAULT_MODEL_CATEGORIES} from '../models/rules.ts';
import type {Daemon} from '../daemon.ts';
import recorded from '../schemas/bound-schemas.json' with {type: 'json'};

type Json = Record<string, unknown>;

/** The account's settings as Settings names them; each key's value schema is the `settings.set` contract's. */
const ACCOUNT_SETTINGS: Readonly<Record<string, {section: string; description: string}>> = {
  defaultModel: {section: 'Models', description: 'The model and effort new chats use: {provider, modelId, thinkingLevel, fastMode}. Fields left out stay as they are, and a model may be named by its id or its name: {"modelId": "Grok 4.7"} switches the model in one change. `describe` lists the providers; `models.listAvailable` lists every model.'},
  codeWritingModel: {section: 'Models', description: 'The model and optional effort coding work uses ({provider, modelId, thinkingLevel?}, the model by its id or name), or null for the default model.'},
  imageGenerationModel: {section: 'Models', description: 'The model `generate_image` uses, or null for the first that can.'},
  modelCategories: {section: 'Models', description: 'Which model a sub-agent gets for "fast", "standard", "deep" and "visual" work: "modelCategories.deep" takes a model as defaultModel does.'},
  customModels: {section: 'Models', description: 'Models added by hand on a custom provider.'},
  compaction: {section: 'Models', description: 'When a long chat is summarised to fit the model (thresholdPercent of its context).'},
  retry: {section: 'Models', description: 'How a failed model request is tried again.'},
  defaultPermissionMode: {section: 'Agent', description: 'New chats\' access: "read-only" (Read only), "guard" (Auto) or "full-access" (Full access).'},
  permission: {section: 'Agent', description: 'The account\'s permission rules and file access for every chat.'},
  followUpBehavior: {section: 'Agent', description: 'A message sent while the agent works: "queue" waits for the turn, "steer" goes in at once.'},
  autoChatTitles: {section: 'Agent', description: 'Name chats from what they are about.'},
  agentTabs: {section: 'Agent', description: 'When the agent\'s idle tabs close ({closeAfterIdleMinutes}).'},
  agentTaskNotifications: {section: 'Agent', description: 'Which agent events notify: needing you, finished tasks, finished routines.'},
  completionSound: {section: 'Agent', description: 'The sound when the agent finishes.'},
  experimental: {section: 'Agent', description: 'Feature switches as Settings shows them (sync, prompt suggestions, keep awake while agents work, and others).'},
  sidepanelSessionOnTabChange: {section: 'Agent', description: 'Whether the side panel starts a new chat when you change tab.'},
  sidebarRecentChatLimit: {section: 'Agent', description: 'How many recent chats the sidebar shows ("3", "5" or "10").'},
  paymentUse: {section: 'Agent', description: 'Whether the agent may pay, and whether it asks first.'},
  communication: {section: 'Agent', description: 'Whether the agent may send messages for you, and whether it asks first.'},
  memory: {section: 'Memory', description: 'Memory: on or off, how long episodes are kept, and overnight tidying.'},
  contextAwareness: {section: 'Memory', description: 'Context Awareness: what the agent may notice from your screen, and pauses.'},
  lasso: {section: 'Lasso', description: 'Lasso: its shortcut and what it does with a selection.'},
  remix: {section: 'Features', description: 'Page remix scripts.'},
  cli: {section: 'Developers', description: 'Chats the `aux` command line starts ({ephemeral}).'},
  stripAiCoAuthoredBy: {section: 'Developers', description: 'Strip AI Co-Authored-By trailers on merge while preserving human co-authors (default true).'},
  threadLifecycle: {section: 'Developers', description: 'Thread lifecycle rules: {autoSettleOnPrMerge, autoSettleIdleDays}.'},
  codingShortcuts: {section: 'Shortcuts', description: 'A chat\'s coding shortcuts the person changed: an action ("plan-mode", "model", "access", "changes", "commit", "push", "pr", "fork", "rewind", "undo", "redo", "approve", "decline", "next-needs-you", "terminal") to its keys as written ("Alt+Command+G"), or "" for none. Actions left out keep their defaults. Write the whole object.'},
  analytics: {section: 'Security & Privacy', description: 'Anonymous usage analytics.'},
  timezone: {section: 'General', description: 'The time zone routines are scheduled in (IANA name).'},
};

/** The procedures behind each Settings page, for the agent to call (`call`) once `describe` has given their inputs. */
const PAGES: Readonly<Record<string, string>> = {
  Agent: 'Instructions are the AGENTS.md file: settings.readContextFile / settings.writeContextFile {fileName: "AGENTS.md", content}. Settings › Agent\'s switches are the keys above.',
  Models: 'models.listAvailable (connected models and their thinking levels), models.listSettingsInventory, models.setCredential / removeCredential (API keys), models.providerCliTurnOn / providerCliTurnOff (local agent CLIs), models.refreshProvider.',
  Routines: 'routines.list, routines.get {routineId}, routines.create {environment: "device", name, prompt, rrule, status?, projectId?, sessionConfig?: {model, permissionMode, notificationsEnabled}}, routines.update {routineId, revision, …}, routines.delete {routineId, revision}, routines.runNow {routineId}. rrule is RFC 5545 (e.g. "FREQ=DAILY;BYHOUR=8;BYMINUTE=0").',
  'Plugins & MCPs': 'mcp.saveServer / deleteServer / setEnabled / connect / connectionStatus / testConnection / refreshTools (MCP servers); projects.listSkillsForSettings / createSkill / updateSkill / deleteSkill / setSkillEnabled (skills); projects.listAgentFiles / saveAgentFile / deleteAgentFile (agents).',
  Memory: 'memory.listFiles / readFile / writeFile / search / listHistory / revertHistoryEntry / runDreaming / rebuildIndex.',
  Channels: 'channels.connections.* (Slack, Discord, Telegram), channels.pairing.*, channels.principals.*, channels.policies.*.',
  Projects: 'projects.list / get / create / update / archive / unarchive / setModelPolicy.',
  Account: 'sync.overview / sync.trigger / sync.status, accounts.auth.updateProfile.',
  Developers: 'developers.installCli / checkCliInstallation / installAuxBrowserSkill, remoteControl.status / enable / disable / pairedDevices / revokeDevice.',
  Browser: 'browser.<method> runs a browser call: link routing, tab cleanup, shortcuts and the theme. `describe` with "browser" lists them.',
};

/** The model coding work uses: `codeWriter` in schemas/bound.ts, which `settings.set` takes beside the recorded keys. */
const CODE_WRITER_SCHEMA = {anyOf: [{type: 'object', properties: {provider: {type: 'string', minLength: 1}, modelId: {type: 'string', minLength: 1}, thinkingLevel: {type: 'string', enum: [...THINKING_ORDER]}}, required: ['provider', 'modelId'], additionalProperties: false}, {type: 'null'}]};
const THREAD_LIFECYCLE_SCHEMA = {type: 'object', properties: {autoSettleOnPrMerge: {type: 'boolean'}, autoSettleIdleDays: {anyOf: [{type: 'integer', minimum: 1, maximum: 365}, {type: 'null'}]}}, required: ['autoSettleOnPrMerge', 'autoSettleIdleDays'], additionalProperties: false};
const setSchemas = new Map<string, unknown>([
  ...(recorded.settingsSetInputSchema as {oneOf: {properties: {key: {const: string}; value: unknown}}[]}).oneOf
    .map(entry => [entry.properties.key.const, entry.properties.value] as const),
  ['codeWritingModel', CODE_WRITER_SCHEMA],
  ['stripAiCoAuthoredBy', {type: 'boolean'}],
  ['threadLifecycle', THREAD_LIFECYCLE_SCHEMA],
  ['codingShortcuts', {type: 'object', propertyNames: {type: 'string', pattern: '^[a-z][a-z-]{0,39}$'}, additionalProperties: {type: 'string', maxLength: 96}}],
]);
const browserSetting = (key: string): BrowserSetting | undefined => BROWSER_SETTINGS.find(setting => setting.key === key);
/** An account setting's value schema, or one field's within it (`defaultModel.thinkingLevel`). */
function schemaAt(root: string, rest: readonly string[]): unknown {
  let schema = setSchemas.get(root) as Json | undefined;
  // A map's entries (`modelCategories.deep`) have its `additionalProperties` schema.
  for (const part of rest) schema = (((schema?.properties as Json | undefined)?.[part]) ?? (isObject(schema?.additionalProperties) ? schema.additionalProperties : undefined)) as Json | undefined;
  return schema ?? null;
}
/** Whether a schema takes text: then a value that looks like JSON is that text, not an encoded object. */
const takesText = (schema: unknown): boolean => isObject(schema) && (schema.type === 'string' || (Array.isArray(schema.type) && schema.type.includes('string'))
  || ['anyOf', 'oneOf'].some(name => Array.isArray(schema[name]) && (schema[name] as unknown[]).some(takesText)));
/** A value as it was meant: some models send an object or array as its JSON text (Muse on the Responses API sent
 * defaultModel that way). Text that parses is read as what it encodes, unless the setting takes text. */
function decoded(value: unknown, schema: unknown): unknown {
  if (typeof value !== 'string' || !/^\s*[[{]/.test(value) || takesText(schema)) return value;
  try { return JSON.parse(value); } catch { return value; }
}
/** A validator's issue list (`[{path, message}]`) as one line the agent can act on. */
function reasonOf(error: unknown): string {
  if (!(error instanceof Error)) return '';
  if (!/^\s*[[{]/.test(error.message)) return ` (${error.message})`;
  try {
    const issues = JSON.parse(error.message) as {path?: (string | number)[]; message?: string}[];
    return Array.isArray(issues) && issues.length ? ` (${issues.slice(0, 4).map(issue => `${issue.path?.length ? issue.path.join('.') : 'the value'}: ${issue.message ?? 'not accepted'}`).join('; ')})` : '';
  } catch { return ''; }
}
/** Why a change didn't take, in words the agent can act on: what the setting takes and how to change one field of it, never
 * the validator's raw issue list. */
function notChanged(key: string, error: unknown, value?: unknown): Error {
  if (error instanceof ModelNotFound) return new Error(`${key} was not changed: ${error.message}`);
  const [root = key, ...rest] = key.split('.'), schema = schemaAt(root, rest), fields = Object.keys(((schema as Json | null)?.properties as Json | undefined) ?? {});
  const asText = typeof value === 'string' && !takesText(schema) ? ' It was sent as text; send the value itself.' : '';
  return new Error([`${key} was not changed: the value does not fit what it takes${reasonOf(error)}.${asText}`,
    `It takes ${JSON.stringify(schema)}.`,
    fields.length ? `Send only the fields to change ({"${fields[0]}": …}); the rest stay as they are.` : '',
    `\`describe\` with key "${root}" gives its schema and its value now.`].filter(Boolean).join(' '));
}

/** A model a change names that the account can't use, or that more than one provider offers: nothing is written. */
class ModelNotFound extends Error {}
type Choice = {provider?: unknown; modelId?: unknown; thinkingLevel?: unknown; fastMode?: unknown};
type ModelEntry = {id: string; name?: string; provider: string; availableThinkingLevels?: string[]};
/** The settings that hold a model choice, and where in each one a choice sits: `defaultModel` and `codeWritingModel` are one,
 * `modelCategories` maps each kind of work to one. */
const CHOICE_SETTINGS = new Set(['defaultModel', 'codeWritingModel', 'modelCategories']);
const CHOICE_FIELDS = ['provider', 'modelId', 'thinkingLevel', 'fastMode'];
const said = (text: unknown) => String(text ?? '').trim().toLowerCase();
const label = (model: ModelEntry) => `${model.provider}/${model.id}${model.name && model.name !== model.id ? ` ("${model.name}")` : ''}`;
/** The model a choice names among the account's models: by its id, then its name, within the provider when one is given,
 * else any provider's, with the current provider's first when several offer it. */
function resolveModel(models: readonly ModelEntry[], wanted: string, provider: string | undefined, currentProvider: string | undefined): ModelEntry {
  const pool = provider ? models.filter(model => model.provider === provider) : models;
  if (provider && !pool.length) throw new ModelNotFound(`no connected provider is called "${provider}". The providers are ${[...new Set(models.map(model => model.provider))].join(', ')}.`);
  const query = said(wanted);
  for (const matches of [pool.filter(model => said(model.id) === query), pool.filter(model => said(model.name) === query)]) {
    if (matches.length === 1) return matches[0]!;
    const current = matches.filter(model => model.provider === currentProvider);
    if (current.length === 1) return current[0]!;
    if (matches.length > 1) throw new ModelNotFound(`"${wanted}" is offered by more than one provider: ${matches.map(label).join(', ')}. Give the provider too.`);
  }
  const near = pool.filter(model => said(model.id).includes(query) || said(model.name).includes(query) || query.split(/[\s/._-]+/).filter(Boolean).every(part => `${said(model.id)} ${said(model.name)}`.includes(part)));
  throw new ModelNotFound(`${provider ? `${provider} has no model` : 'no connected model is'} "${wanted}".${near.length ? ` Close ones: ${near.slice(0, 6).map(label).join(', ')}.` : ' `models.listAvailable` lists every model.'}`);
}
/** Every model-choice object in a schema gets the account's providers as the values `provider` takes. */
function withProviders(schema: unknown, providers: readonly string[]): unknown {
  if (Array.isArray(schema)) return schema.map(each => withProviders(each, providers));
  if (!isObject(schema)) return schema;
  const walked = Object.fromEntries(Object.entries(schema).map(([key, value]) => [key, withProviders(value, providers)]));
  const properties = walked.properties as Json | undefined;
  return properties && 'provider' in properties && 'modelId' in properties && providers.length
    ? {...walked, properties: {...properties, provider: {type: 'string', enum: [...providers]}}} : walked;
}
const browserApiOf = (method: string) => [...BROWSER_METHODS].find(([name]) => name.split('.')[1] === method)?.[1];
/** A browser call that changes nothing. */
const browserReads = (method: string) => method.startsWith('get') || method === 'testRoutingUrl';

export type SettingsControl = ReturnType<typeof settingsControl>;
/** The control for one account. `profileId`: the browser profile a browser setting is changed in (the chat's, else the
 * account's open one). */
export function settingsControl(daemon: Pick<Daemon, 'api' | 'bridge' | 'bus'>, accountId: number, profileId: () => string | undefined, chatSpace?: ChatSpace) {
  const procedure = async (path: string, input: unknown) => (await daemon.api()).call(path, input && typeof input === 'object' && !Array.isArray(input) ? {...input, accountId} : input ?? {accountId}, chatSpace);
  const browser = async (params: Json) => {
    const profile = profileId();
    if (!profile) throw new Error('No Aux window of this account is open, so its browser settings can\'t be reached. Open Aux and try again.');
    return ((await daemon.bridge.runCommand({method: 'Aux.browserSetting', params}, {accountId, profileId: profile, browserMode: 'default'} as never)) as {value?: unknown} | undefined)?.value;
  };
  const changedInBrowser = (key: string) => void daemon.bus.emit('browser-settings:changed', {accountId, key});

  async function readBrowser(setting: BrowserSetting) {
    if (isStored(setting)) return storedValue(setting, await browser({api: setting.api, key: setting.get}));
    const answer = await browser({api: setting.api, method: setting.get});
    return setting.field ? (answer as Json | undefined)?.[setting.field] : answer;
  }
  async function writeBrowser(setting: BrowserSetting, value: unknown) {
    if (!setting.set) throw new Error(`${setting.key} can only be read.`);
    if (isStored(setting)) await browser({api: setting.api, key: setting.set, value: toStore(setting, value)});
    else {
      const answer = await browser({api: setting.api, method: setting.set, args: [setting.wrap ? {[setting.wrap]: value} : value]}) as {success?: boolean; ok?: boolean; error?: string} | undefined;
      if (answer && (answer.success === false || answer.ok === false)) throw new Error(answer.error || `The browser did not change ${setting.key}.`);
    }
    changedInBrowser(setting.key);
    return readBrowser(setting);
  }
  const accountValues = async () => (await procedure('settings.getAll', undefined)) as Json;

  return {
    /** Every setting with its section, what it does, its type and its value now; and the procedures behind each page. */
    async list(section?: string) {
      const wanted = (name: string) => !section || name.toLowerCase() === section.toLowerCase();
      const values = await accountValues();
      const account = Object.entries(ACCOUNT_SETTINGS).filter(([, about]) => wanted(about.section))
        .map(([key, about]) => ({key, ...about, value: values[key] ?? null, schema: (setSchemas.get(key) ?? null) as unknown}));
      if (account.some(entry => CHOICE_SETTINGS.has(entry.key))) {
        const known = await providers();
        for (const entry of account) if (CHOICE_SETTINGS.has(entry.key)) entry.schema = withProviders(entry.schema, known);
      }
      const reachable = profileId() !== undefined;
      const browserSettings = await Promise.all(BROWSER_SETTINGS.filter(setting => wanted(setting.section)).map(async setting => ({
        key: setting.key, section: setting.section, description: setting.description, type: setting.type, ...setting.values ? {values: setting.values} : {},
        value: reachable ? await readBrowser(setting).catch((error: unknown) => ({unavailable: error instanceof Error ? error.message : String(error)})) : {unavailable: 'No Aux window is open.'},
      })));
      return {settings: [...account, ...browserSettings], pages: section ? Object.fromEntries(Object.entries(PAGES).filter(([name]) => wanted(name))) : PAGES};
    },
    async get(key: string) {
      const setting = browserSetting(key);
      if (setting) return readBrowser(setting);
      return readAccount(key);
    },
    /** A whole value, or one field of an object setting by its path (`experimental.promptSuggestions`), merged as Settings
     * merges a page's change (`settings.patch`). */
    async set(key: string, sent: unknown): Promise<{value: unknown; warnings?: string[]}> {
      const setting = browserSetting(key);
      if (setting) return {value: await writeBrowser(setting, sent)};
      const [root, ...rest] = key.split('.');
      if (!root) throw new Error('Name the setting to change.');
      if (!Object.hasOwn(ACCOUNT_SETTINGS, root)) throw new Error(`${key} is not a setting Aux has. \`list\` names them all.`);
      const value = decoded(sent, schemaAt(root, rest));
      try {
        if (CHOICE_SETTINGS.has(root)) return await setChoice(root, rest, value);
        if (rest.length) return await patchField(root, rest, value);
        // An object with some of its fields is a change to those fields, merged under the store's lock as Settings merges
        // a page's change; a whole value replaces what is there.
        return saved(root, partial(root, value) ? await procedure('settings.patch', {key: root, patch: value}) : await procedure('settings.set', {key: root, value}));
      } catch (error) {
        throw notChanged(key, error, value);
      }
    },
    /** What a setting is, takes and holds now (`defaultModel`, `defaultModel.thinkingLevel`, `browser.searchEngine`), or what
     * a procedure or browser call takes. `browser` alone lists every browser call. */
    async describe(path: string) {
      const setting = browserSetting(path);
      if (setting) return {key: setting.key, section: setting.section, description: setting.description, type: setting.type, value: await readBrowser(setting).catch(() => null)};
      const [root = path, ...rest] = path.split('.');
      if (Object.hasOwn(ACCOUNT_SETTINGS, root)) {
        const about = ACCOUNT_SETTINGS[root]!;
        const schema = CHOICE_SETTINGS.has(root) ? withProviders(schemaAt(root, rest), await providers()) : schemaAt(root, rest);
        return {key: path, section: about.section, description: about.description, schema, value: await readAccount(path),
          change: rest.length ? `set "${path}" with a value of this schema` : `set "${root}" with a whole value, only the fields to change, or "${root}.<field>" with one field's value`};
      }
      return describeProcedure(path);
    },
    /** One procedure or browser call. */
    async call(path: string, input: unknown) {
      if (path.startsWith('browser.')) {
        const method = path.slice('browser.'.length), api = browserApiOf(method);
        if (!api) throw new Error(`${path} is not a browser call Aux offers. \`describe\` with "browser" lists them.`);
        const args = decoded(input, null), answer = await browser({api, method, args: args === undefined ? [] : Array.isArray(args) ? args : [args]});
        if (!browserReads(method)) changedInBrowser(path);
        return answer ?? null;
      }
      if (!Object.hasOwn(PROCEDURES, path)) throw new Error(`No procedure ${path}. \`list\` names the ones behind each Settings page.`);
      return (await procedure(path, decoded(input, null))) ?? null;
    },
  };

  /** An account setting's value, or one field of it by its path. */
  async function readAccount(key: string) {
    const [root, ...rest] = key.split('.');
    let value: unknown = await procedure('settings.get', {key: root});
    for (const part of rest) value = (value as Json | undefined)?.[part];
    return value ?? null;
  }
  /** One field of an object setting by its path, merged as Settings merges a page's change (`settings.patch`). */
  async function patchField(root: string, rest: readonly string[], value: unknown) {
    const patch = rest.reduceRight<unknown>((inner, part) => ({[part]: inner}), value) as Json;
    const current = (await procedure('settings.get', {key: root})) as Json | undefined;
    // `settings.patch` merges one level: deeper paths are merged here, on the value as it is now.
    const [first] = rest, merged = rest.length > 1 ? {[first!]: deepMerge(current?.[first!], patch[first!])} : patch;
    return saved(root, await procedure('settings.patch', {key: root, patch: merged}));
  }
  /** What a write kept, as the store answers it (`{settings, warnings}`): the setting's value now and anything it held back. */
  function saved(root: string, answer: unknown) {
    const {settings, warnings} = (answer ?? {}) as {settings?: Json; warnings?: string[]};
    return {value: settings?.[root] ?? null, ...warnings?.length ? {warnings} : {}};
  }
  /** Whether a value for an object setting leaves out some of the fields it requires: then it changes only the ones it names. */
  function partial(root: string, value: unknown) {
    const schema = setSchemas.get(root) as Json | undefined, required = Array.isArray(schema?.required) ? schema.required as string[] : [];
    return isObject(value) && isObject(schema?.properties) && required.some(field => !(field in value));
  }
  /** The providers the account's models come from. */
  async function providers() {
    // The schema stands without the list when the models can't be read now.
    const models = await procedure('models.listAvailable', undefined).catch(() => null) as ModelEntry[] | null;
    return [...new Set((models ?? []).map(model => model.provider))];
  }
  /** A change to a model choice (`defaultModel`, `defaultModel.modelId`, `codeWritingModel`, `modelCategories.deep` …): the
   * fields it names merged onto the choice as it is, the model found among the account's models by its id or name, and the
   * whole choice written in one change, as Settings writes provider and model together. A model the account can't use is
   * never written. */
  async function setChoice(root: string, rest: readonly string[], value: unknown) {
    const current = (await procedure('settings.get', {key: root})) as Json | null | undefined;
    // Where the choice sits in the setting: the setting itself, or one kind of work in `modelCategories`.
    const [kind, field, ...deeper] = root === 'modelCategories' ? rest : [undefined, ...rest];
    const fields = root === 'codeWritingModel' ? ['provider', 'modelId', 'thinkingLevel'] : CHOICE_FIELDS;
    if (deeper.length || (field !== undefined && !fields.includes(field))) throw new Error(`${[root, ...rest].join('.')} is not a field of ${root === 'codeWritingModel' ? 'the coding model' : 'a model choice'} (${fields.join(', ')}).`);
    const categories = {...(current ?? {})} as Record<string, Choice>;
    // A kind of work not set yet is on its built-in choice, which a change starts from.
    const startOf = (name: string): Choice => categories[name] ?? (DEFAULT_MODEL_CATEGORIES as Record<string, Choice>)[name] ?? {};
    if (root === 'modelCategories' && kind === undefined) {
      // The whole map replaces what is there: a kind left out, or given null, goes back to its built-in choice.
      if (!isObject(value)) throw new Error('modelCategories takes {"fast" | "standard" | "deep" | "visual": a model choice, or null for the built-in one}.');
      const entries = await Promise.all(Object.entries(value).filter(([, change]) => change !== null).map(async ([name, change]) =>
        [name, await choiceFrom(startOf(name), isObject(change) ? change : {modelId: change})] as const));
      return saved(root, await procedure('settings.set', {key: root, value: Object.fromEntries(entries)}));
    }
    if (value === null && field === undefined) {
      if (root === 'codeWritingModel') return saved(root, await procedure('settings.set', {key: root, value: null}));
      if (kind === undefined) throw new Error('defaultModel always names a model; give the one to use.');
      // One kind of work back to its built-in choice.
      const {[kind]: _, ...others} = categories;
      return saved(root, await procedure('settings.set', {key: root, value: others}));
    }
    const before = kind === undefined ? (current ?? {}) as Choice : startOf(kind);
    const choice = await choiceFrom(before, field !== undefined ? {[field]: value} : isObject(value) ? value : {modelId: value}, root !== 'codeWritingModel');
    if (root === 'codeWritingModel') return saved(root, await procedure('settings.set', {key: root, value: {provider: choice.provider, modelId: choice.modelId, ...(choice.thinkingLevel ? {thinkingLevel: choice.thinkingLevel} : {})}}));
    if (kind !== undefined) return saved(root, await procedure('settings.patch', {key: root, patch: {[kind]: choice}}));
    return saved(root, await procedure('settings.set', {key: root, value: choice}));
  }
  /** A choice with a change merged on: when the change names a model or provider, the model is found among the account's.
   * A choice that carries an effort and has none yet gets the model's: medium where it has that, else its first. */
  async function choiceFrom(before: Choice, change: Choice, effort = true) {
    const merged = {...before, ...change};
    if (!('modelId' in change) && !('provider' in change)) return {...merged, fastMode: merged.fastMode ?? false};
    const models = ((await procedure('models.listAvailable', undefined)) as ModelEntry[] | null) ?? [];
    const given = typeof change.provider === 'string' && change.provider.trim() ? change.provider.trim() : undefined;
    const model = resolveModel(models, String(merged.modelId ?? ''), given, typeof before.provider === 'string' ? before.provider : undefined);
    const levels = model.availableThinkingLevels ?? [];
    const thinkingLevel = merged.thinkingLevel ?? (levels.includes('medium') ? 'medium' : levels[0] ?? 'off');
    return {...merged, provider: model.provider, modelId: model.id, ...effort ? {thinkingLevel} : {}, fastMode: merged.fastMode ?? false};
  }
  /** What a procedure or browser call takes. */
  async function describeProcedure(path: string) {
    if (path === 'browser') return {calls: Object.fromEntries(Object.entries(BROWSER_CALLS).map(([name, about]) => [`browser.${name}`, about.description])),
      settings: Object.fromEntries(BROWSER_SETTINGS.map(setting => [setting.key, `${isStored(setting) ? '' : `browser.${setting.get}${setting.set ? ` / browser.${setting.set}` : ''}: `}${setting.description}`]))};
    if (path.startsWith('browser.')) {
      const method = path.slice('browser.'.length), api = browserApiOf(method);
      if (!api) throw new Error(`${path} is not a browser call Aux offers. \`describe\` with "browser" lists them.`);
      return {kind: browserReads(method) ? 'query' : 'mutation', description: BROWSER_CALLS[method]?.description ?? BROWSER_SETTINGS.find(setting => setting.get === method || setting.set === method)?.description,
        input: 'An array of the arguments, or one argument.'};
    }
    const found = await (await daemon.api()).schemaOf(path);
    if (!found) throw new Error(`No procedure ${path}.`);
    // `accountId` is this chat's, given by Aux.
    const inputs = found.inputs.map(schema => withoutAccount(schema as Json));
    return {kind: found.kind, input: inputs.length === 1 ? inputs[0] : inputs};
  
  }
}

/** Whether an `aux_settings` action changes anything: what Read only refuses and Auto asks before. */
export function changesSettings(action: string, target: string | undefined): boolean {
  if (action === 'set') return true;
  if (action !== 'call' || !target) return false;
  if (target.startsWith('browser.')) return !browserReads(target.slice('browser.'.length));
  return PROCEDURES[target]?.[0] !== 'q';
}

/** A kept value as the agent is told it: a switch as true or false, a text setting as one of its values. */
function storedValue(setting: BrowserSetting, stored: unknown) {
  if (setting.type === 'boolean') {
    if (setting.booleanText === 'digits') return stored == null ? !!setting.absentIsOn : stored === '1';
    const isOff = stored === false || stored === 'false', isOn = stored === true || stored === 'true';
    return setting.absentIsOn ? !isOff : isOn;
  }
  if (setting.values) return setting.values.includes(stored as string) ? stored : setting.values[0];
  return stored ?? null;
}
/** A value as Settings keeps it: text where Settings writes text, and only a value Settings offers. */
function toStore(setting: BrowserSetting, value: unknown) {
  if (setting.type === 'boolean' && typeof value !== 'boolean') throw new Error(`${setting.key} takes true or false.`);
  if (setting.values && !setting.values.includes(value as string)) throw new Error(`${setting.key} takes ${setting.values.map(each => JSON.stringify(each)).join(' or ')}.`);
  if (setting.booleanText === 'digits') return value ? '1' : '0';
  return setting.booleanText || setting.api === 'pageStorage' ? String(value) : value;
}

const withoutAccount = (schema: Json) => {
  const properties = schema.properties as Json | undefined;
  if (!properties || !('accountId' in properties)) return schema;
  const {accountId: _, ...rest} = properties;
  return {...schema, properties: rest, ...Array.isArray(schema.required) ? {required: (schema.required as string[]).filter(name => name !== 'accountId')} : {}};
};
const isObject = (value: unknown): value is Json => !!value && typeof value === 'object' && !Array.isArray(value);
const deepMerge = (base: unknown, change: unknown): unknown => isObject(base) && isObject(change)
  ? {...base, ...Object.fromEntries(Object.entries(change).map(([key, value]) => [key, deepMerge(base[key], value)]))} : change;
