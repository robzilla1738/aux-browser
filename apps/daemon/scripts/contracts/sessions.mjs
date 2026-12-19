import {z} from 'zod';
import {modelSelectionSchema, sessionPermissionModeSchema} from './settings.mjs';

const string = z.string(), text = string.min(1), label = string.optional(), id = text.optional();
const bool = z.boolean(), flag = bool.optional(), off = bool.default(false);
const int = z.int(), count = int.nonnegative(), positive = int.positive();
const nullable = string.nullable(), timestamp = z.unknown();
const browserModeSchema = z.enum(['default', 'incognito']);
const browserBindingSchema = z.object({
  profileId: text, browserMode: browserModeSchema.default('default').optional(),
  windowId: int.optional(), anchorTargetId: id,
});
export const sessionIdSchema = text.max(128).regex(/^[A-Za-z0-9_-]+$/);
const sessionStatusSchema = z.enum(['idle', 'running', 'suspended', 'errored', 'interrupted', 'aborted']);
const runtimeOptions = {
  promptSet: z.enum(['aux', 'supplied']).optional(),
  agent: text.max(96).nullable().optional(),
};
const sessionRuntimeConfigPatchSchema = z.object({
  memoryExtractionDisabled: flag, proactiveMode: flag, strictModelSelection: flag, finalConfirm: flag,
  takeScreenshotOnEverySnapshot: flag, ...runtimeOptions, workingDirs: z.array(text).optional(),
});
const sessionRuntimeConfigSchema = z.object({
  memoryExtractionDisabled: off, proactiveMode: off, strictModelSelection: off, finalConfirm: off,
  takeScreenshotOnEverySnapshot: off, ...runtimeOptions, workingDirs: z.array(text).default([]),
});
const visibility = z.enum(['exclude', 'include', 'only']);
const include = z.enum(['exclude', 'include']);
const sessionListOptionsSchema = z.object({
  projectId: nullable.optional(), archived: visibility.default('exclude'), pinned: z.enum(['include', 'only', 'exclude']).default('include'),
  parent: z.enum(['root', 'all']).default('root'), order: z.enum(['desc', 'asc']).default('desc'),
  ephemeral: visibility.default('exclude'), routines: include.default('exclude'),
  standaloneRoutines: visibility.default('include'), coders: include.default('include'), routineId: label,
  statuses: z.array(sessionStatusSchema).optional(), cursor: count.optional(), limit: positive.max(200).optional(),
});
const sessionPathSchema = z.object({accountId: count, path: text, session: z.object({id: text}).optional()});
const query = {param: {in: 'query'}};
const preview = max => positive.max(max).optional().meta(query);
const routineTypeSchema = z.enum(['standalone', 'child', 'internal']);
const routineStatus = z.enum(['active', 'paused', 'completed', 'deleted']);
const schedule = {name: text, prompt: text, rrule: text, status: z.enum(['active', 'paused']).optional()};
const revision = positive.nullable().optional();
const sessionConfig = z.object({
  model: modelSelectionSchema.optional(), harnessId: z.enum(['v1', 'orchestrator', 'worker', 'coder']).optional(),
  permissionMode: sessionPermissionModeSchema.optional(), notificationsEnabled: flag,
});
const origin = z.discriminatedUnion('type', [
  z.object({type: z.literal('user')}),
  z.object({type: z.literal('session-message'), sessionId: string, messageId: string}),
  z.object({type: z.literal('channel-message'), channelId: string, messageId: string}),
]);
export default {
  browserBindingSchema, browserModeSchema,
  chromiumProfileContextSchema: z.object({
    bindingVersion: positive.optional(), chromiumProfileId: id, syncProfileId: id, auxUserId: id, localOnly: flag,
    profileId: text, profilePath: label, profileIndex: count.optional(), boundUserId: id, boundAccountId: count.optional(),
  }),
  createSessionInputSchema: z.object({
    id: sessionIdSchema.optional(), harnessId: z.enum(['v1', 'orchestrator', 'worker']).optional(), projectId: nullable.optional(),
    parentId: label, title: label, status: sessionStatusSchema.optional(), trigger: z.unknown().optional(),
    triggerIdempotencyKey: label, routineId: label, channelRouteKey: label, activeTabTargetId: label,
    browserBinding: browserBindingSchema.optional(), incognito: flag, ephemeral: flag,
    runtimeConfig: sessionRuntimeConfigPatchSchema.optional(), model: modelSelectionSchema.optional(),
    permissionMode: sessionPermissionModeSchema.optional(), permission: z.unknown().optional(),
  }),
  createdRoutineResultSchema: z.object({routine: z.object({id: string, name: text, rrule: text, status: routineStatus})}),
  fileAttachmentSchema: z.object({
    id: text, type: z.literal('file'), name: text, mimeType: text, path: label, data: label,
    pastedText: z.object({characterCount: count, preview: string.max(80)}).optional(),
  }),
  legacyLastFocusedWindowSchema: z.object({id: int}),
  legacyWindowSchema: z.object({id: int, type: string.default('unknown'), focused: off, tabs: z.array(z.unknown()).default([])}),
  openAppSchema: z.object({appName: string, appPath: string, default: flag, iconDataUrl: label}),
  openFileSchema: sessionPathSchema.extend({mode: z.enum(['open', 'reveal']).default('open')}),
  openWithSchema: sessionPathSchema.extend({appPath: text}),
  queuedUserMessageSchema: z.object({role: z.literal('user'), content: z.unknown(), timestamp: z.number()}),
  routineCreateSchema: z.object({
    environment: z.literal('device').default('device'), ...schedule, projectId: nullable.optional(),
    browserBinding: browserBindingSchema.optional(), sessionConfig: sessionConfig.optional(),
  }),
  routineSchema: z.object({
    id: string, name: text, prompt: text, rrule: text, type: routineTypeSchema, environment: z.enum(['device', 'cloud']),
    deviceId: nullable, revision, appliedRevision: revision, parentSessionId: nullable, projectId: nullable, channelId: nullable,
    status: routineStatus, nextRunAt: timestamp.nullable(), metadata: z.object({origin: origin.optional(), memoryPath: label}),
    sessionConfig, createdAt: timestamp, updatedAt: timestamp, pausedAt: timestamp.nullable(), deletedAt: timestamp.nullable(),
  }),
  routineTypeSchema,
  routineUpdateSchema: z.object(schedule).partial().extend({sessionConfig: sessionConfig.optional(), revision}),
  sessionFileMetadataSchema: z.object({
    path: string, name: string, extension: label, size: count, mtimeMs: z.number(), mimeType: string,
    kind: z.enum(['directory', 'image', 'pdf', 'html', 'text', 'binary']), canPreviewInline: bool,
  }),
  sessionFileQuerySchema: z.object({
    path: text.meta(query), previewMaxWidth: preview(4096), previewMaxHeight: preview(4096), previewMaxBytes: preview(10 * 1024 * 1024),
  }),
  sessionIdSchema, sessionListOptionsSchema, sessionPathSchema,
  sessionPreviewItemsOptionsSchema: sessionListOptionsSchema.extend({
    projectIds: z.array(text).optional(), q: label, sessionIds: z.array(text).optional(), starterId: id, pinnedFirst: bool.default(true),
  }),
  sessionRuntimeConfigPatchSchema, sessionRuntimeConfigSchema, sessionStatusSchema,
};
