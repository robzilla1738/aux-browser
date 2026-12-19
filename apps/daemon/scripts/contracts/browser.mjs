import {z} from 'zod';

// Wire formats shared with the browser extension. bridge.ts extends these declarations
// with runtime refinements and the commands supplied by each browser feature.
const string = z.string(), id = string.min(1), int = z.int(), count = int.nonnegative();
const bool = z.boolean(), flag = bool.optional(), label = string.optional();
const optionalId = id.optional(), empty = string.default(''), yes = bool.default(true);
const success = z.object({success: yes});
const target = {targetId: id};
const diagnostics = z.object({
  windowCount: count, windowCountByType: z.record(string, count), tabCount: count, lastFocusedError: label,
});
const cookiePolicy = z.enum(['allow', 'block']);
const sound = z.enum(['notification', 'success']);
const customSound = z.object({mimeType: id, data: id}).optional();
const refIds = z.array(id).min(1);
const result = z.object({success: yes, error: label});
const values = z.record(string, z.unknown());
const boundedId = id.max(256);
// Keep the bridge's published JSON spelling for the two UUID sentinels.
// bound.ts validates UUIDs by format, using Zod's UUID parser.
const uuid = z.uuid().meta({pattern: z.toJSONSchema(z.uuid()).pattern
  .replace('00000000-0000-0000-0000-000000000000', '<id 291>')
  .replace('ffffffff-ffff-ffff-ffff-ffffffffffff', '<id 292>')});
const method = name => z.literal('Aux.' + name);
const request = (name, fields) => z.object({method: method(name), params: z.object(fields)});
const items = fields => z.object({items: z.array(z.object(fields))});
const openBrowserTabSchema = z.object({
  id: string, targetId: string, url: string, title: empty, faviconUrl: empty, active: bool.default(false),
  windowId: int, folderId: label, focusedWindow: flag, group: z.object({id: int, title: string}).optional(),
});

const commands = {
  openBrowserTabSchema,
  listTabsRequestSchema: request('listTabs', {
    accountId: count.optional(), groupWindowId: count.optional(),
    extensionId: string.regex(/^[a-p]{32}$/).optional(), includeFolders: flag,
  }),
  listTabsResponseSchema: z.object({
    items: z.array(openBrowserTabSchema), folders: z.array(z.object({id: string, title: string, parentId: label})).optional(),
  }),
  ownsTargetRequestSchema: request('ownsTarget', target),
  ownsTargetResponseSchema: z.object({owned: bool}),
  createAgentTabRequestSchema: request('createAgentTab', {url: id, anchorTargetId: optionalId}),
  createAgentTabResponseSchema: z.object({...target, tabId: count, windowId: int}),
  resolveBindingWindowRequestSchema: request('resolveBindingWindow', {}),
  resolveBindingWindowResponseSchema: z.discriminatedUnion('status', [
    z.object({status: z.literal('ok'), windowId: int, via: z.enum(['last-focused', 'single-window', 'focused-flag']),
      anchorTargetId: optionalId, diagnostics}),
    z.object({status: z.literal('no-normal-window'), diagnostics}),
    z.object({status: z.literal('tabs-without-normal-window'), diagnostics}),
    z.object({status: z.literal('ambiguous-windows'), candidateWindowIds: z.array(int).min(2), diagnostics}),
  ]),
  searchHistoryRequestSchema: request('searchHistory', {
    query: empty, startTime: z.number().positive().optional(), endTime: z.number().positive().optional(),
    maxResults: int.positive().optional(),
  }),
  searchHistoryResponseSchema: items({
    id: string, url: string, title: empty, faviconUrl: empty,
    visitCount: z.number().nonnegative().default(0), typedCount: z.number().nonnegative().default(0),
    lastVisitTime: z.number().default(0),
  }),
  getThirdPartyCookiesRequestSchema: request('getThirdPartyCookies', {}),
  thirdPartyCookiesSettingResponseSchema: z.object({
    value: cookiePolicy.nullable(),
    levelOfControl: z.enum(['not_controllable', 'controlled_by_other_extensions',
      'controllable_by_this_extension', 'controlled_by_this_extension']).nullable(),
    isAvailable: bool,
  }),
  setThirdPartyCookiesRequestSchema: request('setThirdPartyCookies', {value: cookiePolicy}),
  setThirdPartyCookiesResponseSchema: success,
  ensureTabInAiTabsGroupRequestSchema: request('ensureTabInAiTabsGroup', target),
  ensureTabInAiTabsGroupResponseSchema: z.object({success: yes, groupId: count, tabId: count}),
  controlTabRequestSchema: z.object({
    method: method('controlTab'),
    params: z.discriminatedUnion('action', [
      z.object({action: z.literal('open'), url: id, targetId: optionalId}),
      z.object({action: z.literal('close'), targetId: optionalId, url: optionalId, skipIfActive: flag}),
    ]),
  }),
  controlTabResponseSchema: z.object({
    success: yes, action: z.enum(['open', 'close']), created: flag, closed: flag, tabId: count.optional(), targetId: optionalId,
  }),
  waitForDownloadRequestSchema: request('waitForDownload', {
    startedAfterMs: count, timeoutMs: int.positive().optional(), expectedFilename: optionalId, referrerUrl: optionalId,
  }),
  waitForDownloadResponseSchema: z.object({downloadId: count, absolutePath: id}),
  showNotificationRequestSchema: request('showNotification', {
    title: id, message: id, contextMessage: label, clickPath: string.startsWith('/').optional(),
    type: z.enum(['basic', 'image', 'list', 'progress']).default('basic'), requireInteraction: flag,
    silent: flag, sound: sound.optional(), customSound, buttons: z.array(z.object({title: id})).max(2).optional(),
    imageUrl: label, progress: count.max(100).optional(), items: z.array(z.object({title: string, message: string})).optional(),
  }),
  showNotificationResponseSchema: z.object({notificationId: string}),
  playNotificationSoundRequestSchema: request('playNotificationSound', {sound, customSound}),
  playNotificationSoundResponseSchema: z.object({ok: z.literal(true)}),
  grantNotificationPermissionRequestSchema: request('grantNotificationPermission', target),
  grantNotificationPermissionResponseSchema: success,
  revokeNotificationPermissionRequestSchema: request('revokeNotificationPermission', {origin: z.url()}),
  revokeNotificationPermissionResponseSchema: z.object({revoked: bool}),
  clearAiTabsGroupRequestSchema: request('clearAiTabsGroup', {keepTargetIds: z.array(id).optional()}),
  clearAiTabsGroupResponseSchema: z.object({success: yes, closedCount: count}),
  callExtensionMv3ApiRequestSchema: request('callExtensionMV3Api', {method: z.unknown(), args: z.array(z.unknown()).default([])}),
  callExtensionMv3ApiResponseSchema: z.unknown(),
  openProfileUrlRequestSchema: request('openProfileUrl', {url: z.url()}),
  openProfileUrlResponseSchema: success,
  pickDirectoryRequestSchema: request('pickDirectory', {prompt: optionalId}),
  pickDirectoryResponseSchema: z.object({status: z.enum(['selected', 'cancelled', 'unavailable']), path: optionalId}),

  createPasswordManagerGeneratedPasswordRefRequestSchema: request('createPasswordManagerGeneratedPasswordRef', {
    options: z.object({length: int.positive().optional(),
      include: z.array(z.enum(['lowercase', 'uppercase', 'digit', 'symbol'])).optional(), symbols: label}).optional(),
  }),
  createPasswordManagerGeneratedPasswordRefResponseSchema: z.object({refId: id}),
  fillPasswordManagerGeneratedPasswordRefRequestSchema: request('fillPasswordManagerGeneratedPasswordRef', {...target, refId: id}),
  fillPasswordManagerGeneratedPasswordRefResponseSchema: result,
  resolvePasswordManagerGeneratedPasswordRefsRequestSchema: request('resolvePasswordManagerGeneratedPasswordRefs', {refIds}),
  resolvePasswordManagerGeneratedPasswordRefsResponseSchema: z.object({refs: z.array(z.object({refId: id, password: string}))}),
  clearPasswordManagerGeneratedPasswordRefsRequestSchema: request('clearPasswordManagerGeneratedPasswordRefs', {refIds}),
  clearPasswordManagerGeneratedPasswordRefsResponseSchema: success,
  performPasswordManagerAutofillRequestSchema: request('performPasswordManagerAutofill', {
    pwmAccountId: uuid, ...target, itemId: id, agentSessionId: optionalId,
  }),
  performPasswordManagerAutofillResponseSchema: result,
  applePasswordsCapabilitiesRequestSchema: request('applePasswords.capabilities', {}),
  applePasswordsCapabilitiesResponseSchema: z.object({capabilities: values.default({})}),
  applePasswordsRequestAuthRequestSchema: request('applePasswords.requestAuth', {}),
  applePasswordsRequestAuthResponseSchema: z.object({status: z.literal('auth-requested'), instruction: string}),
  applePasswordsVerifyAuthRequestSchema: request('applePasswords.verifyAuth', {pin: id}),
  applePasswordsVerifyAuthResponseSchema: z.object({status: z.literal('authenticated')}),
  applePasswordsListLoginsRequestSchema: request('applePasswords.listLogins', {url: id}),
  applePasswordsListLoginsResponseSchema: items({username: string, domains: z.array(string)}),
  applePasswordsGetPasswordsRequestSchema: request('applePasswords.getPasswords', {url: id, username: label}),
  applePasswordsGetPasswordsResponseSchema: items({username: string, domain: string, password: string}),
  applePasswordsSaveLoginRequestSchema: request('applePasswords.saveLogin', {url: id, username: id, password: id}),
  applePasswordsSaveLoginResponseSchema: z.object({
    status: z.literal('saved'), username: string, domain: string, passwordSaved: z.literal(true),
  }),
  applePasswordsGetOtpsRequestSchema: request('applePasswords.getOtps', {url: id}),
  applePasswordsGetOtpsResponseSchema: items({username: string, domain: string, code: string, source: label}),
  cookieSyncContextRequestSchema: request('getCookieSyncContext', {accountId: count, profileId: id, userId: id}),
  cookieRestoreRequestSchema: request('restoreCookieSnapshot', {
    accountId: count, profileId: boundedId, userId: boundedId, generation: count.max(2 ** 31 - 1),
    browserContextId: boundedId, cookieBindingEpoch: boundedId, revision: int.positive(),
    objectSha256: string.regex(/^[a-f0-9]{64}$/), cookies: z.array(z.unknown()).max(20_000),
  }),
};

// The worker only receives extension commands. The daemon handles the directory chooser.
const worker = [
  commands.cookieSyncContextRequestSchema, commands.cookieRestoreRequestSchema, commands.listTabsRequestSchema,
  commands.ownsTargetRequestSchema, commands.createAgentTabRequestSchema, commands.openProfileUrlRequestSchema,
  commands.resolveBindingWindowRequestSchema, commands.searchHistoryRequestSchema, commands.getThirdPartyCookiesRequestSchema,
  commands.setThirdPartyCookiesRequestSchema, commands.ensureTabInAiTabsGroupRequestSchema, commands.controlTabRequestSchema,
  commands.waitForDownloadRequestSchema, commands.showNotificationRequestSchema, commands.playNotificationSoundRequestSchema,
  commands.grantNotificationPermissionRequestSchema, commands.revokeNotificationPermissionRequestSchema,
  commands.clearAiTabsGroupRequestSchema, commands.callExtensionMv3ApiRequestSchema,
  commands.createPasswordManagerGeneratedPasswordRefRequestSchema, commands.fillPasswordManagerGeneratedPasswordRefRequestSchema,
  commands.resolvePasswordManagerGeneratedPasswordRefsRequestSchema, commands.clearPasswordManagerGeneratedPasswordRefsRequestSchema,
  commands.performPasswordManagerAutofillRequestSchema, commands.applePasswordsCapabilitiesRequestSchema,
  commands.applePasswordsRequestAuthRequestSchema, commands.applePasswordsVerifyAuthRequestSchema,
  commands.applePasswordsListLoginsRequestSchema, commands.applePasswordsGetPasswordsRequestSchema,
  commands.applePasswordsSaveLoginRequestSchema, commands.applePasswordsGetOtpsRequestSchema,
  request('validateTabReferences', {
    references: z.array(z.object({...target, url: id, documentCapability: uuid})).min(1).max(64),
  }),
  request('routeBrowserLink', {
    operation: z.enum(['open', 'resolve', 'list']), url: string.max(16384).optional(),
    profile: string.max(256).optional(), space: string.max(256).optional(),
  }),
];
commands.extensionRequestSchema = z.discriminatedUnion('method', worker);
commands.requestSchema = z.discriminatedUnion('method', [...worker, commands.pickDirectoryRequestSchema]);

const identity = {accountId: count, profileId: id, browserMode: z.enum(['default', 'incognito']).default('default')};
const route = z.object({...identity, windowId: int.optional()});
const commandRoute = route.partial({accountId: true, profileId: true});
const run = {id: z.number(), method: z.literal('runCommand')};
const protocol = {
  routeSchema: route,
  registerMessageSchema: z.object({method: z.literal('register'), connectionId: id, route: z.object(identity)}),
  registeredMessageSchema: z.object({method: z.literal('registered'), connectionId: id}),
  commandRouteSchema: commandRoute,
  commandRequestSchema: z.object({command: commands.requestSchema, route: commandRoute}),
  runCommandMessageSchema: z.object({...run, command: commands.extensionRequestSchema, route}),
  runCommandMessageEnvelopeSchema: z.object({...run, command: z.object({method: string})}),
  cancelCommandMessageSchema: z.object({id: z.number(), method: z.literal('cancelCommand')}),
  runCommandMessageResponseSchema: z.object({id: z.number(), result: z.unknown(),
    error: label, code: string.max(64).optional(), data: values.optional()}),
  pingMessageSchema: z.object({method: z.literal('ping')}),
  pingMessageResponseSchema: z.object({method: z.literal('pong')}),
};
const describe = schemas => Object.fromEntries(Object.entries(schemas).map(([name, schema]) => [name, z.toJSONSchema(schema)]));
export default {protocol: describe(protocol), commands: describe(commands)};
