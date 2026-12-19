// Typed SQLite tables used by the local stores.
import {sql} from 'drizzle-orm';
import {type AnySQLiteColumn, index, integer, primaryKey, sqliteTable, text, uniqueIndex} from 'drizzle-orm/sqlite-core';

export const USER_VERSION = 20;

export const ChannelConnectionTable = sqliteTable("channel_connections", {
  id: text("id").primaryKey().notNull(),
  platform: text("platform").notNull(),
  displayName: text("display_name").notNull(),
  configJson: text("config_json", {mode: 'json'}).notNull().default({}),
  botUserId: text("bot_user_id"),
  botName: text("bot_name"),
  enabled: integer("enabled", {mode: 'boolean'}).notNull().default(true),
  status: text("status").notNull().default("disconnected"),
  statusCode: text("status_code"),
  statusMessage: text("status_message"),
  createdAt: integer("created_at", {mode: 'timestamp'}).notNull().default(sql`(unixepoch())`),
  updatedAt: integer("updated_at", {mode: 'timestamp'}).notNull().default(sql`(unixepoch())`),
}, table => [
  index("idx_channel_connections_enabled").on(table.enabled, table.status),
  index("idx_channel_connections_platform").on(table.platform),
]);

export const ChannelConversationTable = sqliteTable("channel_conversations", {
  id: text("id").primaryKey().notNull(),
  connectionId: text("connection_id").notNull().references((): AnySQLiteColumn => ChannelConnectionTable.id, {onDelete: 'cascade'}),
  platform: text("platform").notNull(),
  transportThreadId: text("transport_thread_id").notNull(),
  transportChannelId: text("transport_channel_id").notNull(),
  kind: text("kind").notNull(),
  conversationKey: text("scope_key").notNull(),
  participantId: text("participant_id"),
  routeKey: text("route_key").notNull(),
  sessionId: text("session_id").references((): AnySQLiteColumn => SessionTable.id, {onDelete: 'set null'}),
  title: text("title"),
  lastInboundAt: integer("last_inbound_at"),
  historyWatermark: integer("history_watermark").notNull().default(0),
  pendingToolCallId: text("pending_tool_call_id"),
  pendingKind: text("pending_kind"),
  pendingRequesterId: text("pending_requester_id"),
  createdAt: integer("created_at", {mode: 'timestamp'}).notNull().default(sql`(unixepoch())`),
  updatedAt: integer("updated_at", {mode: 'timestamp'}).notNull().default(sql`(unixepoch())`),
}, table => [
  index("idx_channel_conversations_connection_thread").on(table.connectionId, table.transportThreadId),
  uniqueIndex("idx_channel_conversations_route_key").on(table.routeKey),
  index("idx_channel_conversations_scope_inbound").on(table.conversationKey, table.lastInboundAt),
  index("idx_channel_conversations_session").on(table.sessionId),
]);

export const ChannelOutboxTable = sqliteTable("channel_outbox", {
  id: text("id").primaryKey().notNull(),
  connectionId: text("connection_id").notNull().references((): AnySQLiteColumn => ChannelConnectionTable.id, {onDelete: 'cascade'}),
  conversationId: text("conversation_id").notNull().references((): AnySQLiteColumn => ChannelConversationTable.id, {onDelete: 'cascade'}),
  sessionId: text("session_id").notNull(),
  runId: text("run_id"),
  logicalKey: text("logical_key").notNull(),
  state: text("state").notNull(),
  desiredText: text("desired_text"),
  finalRevision: integer("final_revision"),
  platformMessageIds: text("platform_message_ids", {mode: 'json'}),
  payloadJson: text("payload_json", {mode: 'json'}).notNull(),
  attemptCount: integer("attempt_count").notNull().default(0),
  nextAttemptAt: integer("next_attempt_at", {mode: 'timestamp'}),
  lastErrorCode: text("last_error_code"),
  createdAt: integer("created_at", {mode: 'timestamp'}).notNull().default(sql`(unixepoch())`),
  updatedAt: integer("updated_at", {mode: 'timestamp'}).notNull().default(sql`(unixepoch())`),
  deliveredAt: integer("delivered_at", {mode: 'timestamp'}),
}, table => [
  index("idx_channel_outbox_conversation").on(table.conversationId),
  uniqueIndex("idx_channel_outbox_logical_key").on(table.logicalKey),
  index("idx_channel_outbox_state_next").on(table.state, table.nextAttemptAt),
]);

export const ChannelPairingRequestTable = sqliteTable("channel_pairing_requests", {
  id: text("id").primaryKey().notNull(),
  connectionId: text("connection_id").notNull().references((): AnySQLiteColumn => ChannelConnectionTable.id, {onDelete: 'cascade'}),
  senderId: text("sender_id").notNull(),
  senderName: text("sender_name"),
  transportThreadId: text("transport_thread_id").notNull(),
  transportChannelId: text("transport_channel_id"),
  promptMessageId: text("prompt_message_id"),
  approvalPromptsJson: text("approval_prompts_json", {mode: 'json'}).notNull().default([]),
  inboundEventJson: text("inbound_event_json", {mode: 'json'}),
  createdAt: integer("created_at").notNull(),
  lastSeenAt: integer("last_seen_at").notNull(),
  expiresAt: integer("expires_at").notNull(),
}, table => [
  uniqueIndex("idx_channel_pairing_connection_sender").on(table.connectionId, table.senderId),
]);

export const ChannelPendingEventTable = sqliteTable("channel_pending_events", {
  id: integer("id").primaryKey(),
  connectionId: text("connection_id").notNull().references((): AnySQLiteColumn => ChannelConnectionTable.id, {onDelete: 'cascade'}),
  conversationKey: text("conversation_key").notNull(),
  platformMessageId: text("platform_message_id").notNull(),
  senderId: text("sender_id").notNull(),
  senderLabel: text("sender_label").notNull(),
  occurredAt: integer("occurred_at", {mode: 'timestamp'}).notNull(),
  text: text("text").notNull(),
  createdAt: integer("created_at", {mode: 'timestamp'}).notNull().default(sql`(unixepoch())`),
}, table => [
  index("idx_channel_pending_events_conversation").on(table.conversationKey, table.id),
  uniqueIndex("idx_channel_pending_events_message").on(table.conversationKey, table.platformMessageId),
]);

export const ChannelPolicyTable = sqliteTable("channel_policies", {
  connectionId: text("connection_id").primaryKey().notNull().references((): AnySQLiteColumn => ChannelConnectionTable.id, {onDelete: 'cascade'}),
  policyJson: text("policy_json", {mode: 'json'}).notNull(),
  updatedAt: integer("updated_at", {mode: 'timestamp'}).notNull().default(sql`(unixepoch())`),
});

export const ChannelPrincipalTable = sqliteTable("channel_principals", {
  connectionId: text("connection_id").notNull().references((): AnySQLiteColumn => ChannelConnectionTable.id, {onDelete: 'cascade'}),
  senderId: text("sender_id").notNull(),
  displayName: text("display_name"),
  canApprovePairing: integer("can_approve_pairing", {mode: 'boolean'}).notNull().default(false),
  pairedAt: integer("paired_at", {mode: 'timestamp'}).notNull().default(sql`(unixepoch())`),
  lastSeenAt: integer("last_seen_at", {mode: 'timestamp'}),
}, table => [
  primaryKey({columns: [table.connectionId, table.senderId]}),
]);

export const ChannelThreadParticipationTable = sqliteTable("channel_thread_participation", {
  connectionId: text("connection_id").notNull().references((): AnySQLiteColumn => ChannelConnectionTable.id, {onDelete: 'cascade'}),
  transportThreadId: text("transport_thread_id").notNull(),
  botUserId: text("bot_user_id").notNull(),
  lastParticipatedAt: integer("last_participated_at").notNull(),
}, table => [
  primaryKey({columns: [table.connectionId, table.transportThreadId, table.botUserId]}),
]);

export const InboxMessageTable = sqliteTable("inbox_messages", {
  id: text("id").primaryKey().notNull(),
  source: text("source").notNull(),
  externalConversationId: text("external_conversation_id"),
  externalEventId: text("external_event_id"),
  threadKey: text("thread_key"),
  title: text("title").notNull(),
  preview: text("preview"),
  content: text("content").notNull(),
  from: text("from", {mode: 'json'}).default(sql`(NULL)`),
  metadata: text("metadata", {mode: 'json'}).notNull().default({}),
  receivedAt: text("received_at").notNull(),
  deliveryState: text("delivery_state").notNull().default("pending"),
}, table => [
  index("idx_inbox_received_at").on(table.receivedAt),
  index("idx_inbox_source_conversation").on(table.source, table.externalConversationId),
  index("idx_inbox_source_external").on(table.source, table.externalEventId),
]);

export const MemoryHistoryProjectionStateTable = sqliteTable("memory_history_projection_state", {
  id: integer("id").primaryKey().notNull(),
  jsonlReadOffset: integer("jsonl_read_offset").notNull(),
  backfillOffset: integer("backfill_offset").notNull(),
});

export const NotificationGrantTable = sqliteTable("notification_grants", {
  origin: text("origin").primaryKey().notNull(),
  grantedAt: text("granted_at").notNull(),
  grantedBySessionId: text("granted_by_session_id").references((): AnySQLiteColumn => SessionTable.id, {onDelete: 'set null'}),
  revokedAt: text("revoked_at"),
});

export const ProjectTable = sqliteTable("projects", {
  id: text("id").primaryKey().notNull(),
  name: text("name").notNull(),
  icon: text("icon").notNull().default("folder"),
  color: text("color").notNull().default("mono"),
  workspacePath: text("workspace_path").notNull(),
  lastActiveAt: integer("last_active_at", {mode: 'timestamp'}),
  archivedAt: integer("archived_at", {mode: 'timestamp'}),
  createdAt: integer("created_at", {mode: 'timestamp'}).notNull().default(sql`(unixepoch())`),
  updatedAt: integer("updated_at", {mode: 'timestamp'}).notNull().default(sql`(unixepoch())`),
  additionalFolders: text("additional_folders", {mode: 'json'}).notNull().default([]),
});

export const RoutineTable = sqliteTable("routines", {
  id: text("id").primaryKey(),
  type: text("type").notNull(),
  environment: text("environment").notNull(),
  deviceId: text("device_id"),
  name: text("name").notNull(),
  prompt: text("prompt").notNull(),
  rrule: text("rrule").notNull(),
  parentSessionId: text("parent_session_id"),
  projectId: text("project_id"),
  channelId: text("channel_id"),
  status: text("status").notNull(),
  nextRunAt: text("next_run_at"),
  pausedAt: integer("paused_at", {mode: 'timestamp'}),
  deletedAt: integer("deleted_at", {mode: 'timestamp'}),
  createdAt: integer("created_at", {mode: 'timestamp'}).notNull(),
  updatedAt: integer("updated_at", {mode: 'timestamp'}).notNull(),
  metadata: text("metadata", {mode: 'json'}).notNull().default({}),
  sessionConfig: text("session_config", {mode: 'json'}).notNull().default({}),
  revision: integer("revision"),
  syncDefinition: text("sync_definition", {mode: 'json'}),
}, table => [
  index("idx_routines_parent_session").on(table.parentSessionId),
  uniqueIndex("idx_routines_standalone_parent").on(table.parentSessionId),
  index("idx_routines_v2_next_run").on(table.status, table.nextRunAt),
]);

export const RoutineV1Table = sqliteTable("routines_v1", {
  id: text("id").primaryKey().notNull(),
  projectId: text("project_id").references((): AnySQLiteColumn => ProjectTable.id, {onDelete: 'set null'}),
  name: text("name").notNull(),
  prompt: text("prompt").notNull(),
  kind: text("kind").notNull(),
  triggerKind: text("trigger_kind").notNull().default("schedule"),
  eventFilter: text("event_filter"),
  expiresAt: text("expires_at"),
  state: text("state").notNull().default("active"),
  source: text("source").notNull().default("manual"),
  scheduleKind: text("schedule_kind").notNull().default("recurring"),
  rrule: text("rrule").notNull(),
  runAt: text("run_at"),
  timezone: text("timezone").notNull(),
  targetSessionId: text("target_session_id").references((): AnySQLiteColumn => SessionTable.id, {onDelete: 'set null'}),
  model: text("model"),
  permissionMode: text("permission_mode"),
  runtimeConfig: text("runtime_config"),
  browserBinding: text("browser_binding"),
  nextRunAt: text("next_run_at"),
  pausedAt: integer("paused_at"),
  pausedBy: text("paused_by"),
  pauseReason: text("pause_reason"),
  deletedAt: integer("deleted_at"),
  suggestionReason: text("suggestion_reason"),
  dismissedAt: integer("dismissed_at"),
  createdBySessionId: text("created_by_session_id").references((): AnySQLiteColumn => SessionTable.id, {onDelete: 'set null'}),
  createdAt: integer("created_at").notNull().default(sql`(unixepoch())`),
  updatedAt: integer("updated_at").notNull().default(sql`(unixepoch())`),
}, table => [
  index("idx_routines_next_run").on(table.nextRunAt, table.pausedAt, table.deletedAt),
  index("idx_routines_project_deleted").on(table.projectId, table.deletedAt),
  index("idx_routines_state_deleted").on(table.state, table.deletedAt),
  index("idx_routines_target_session").on(table.targetSessionId),
  index("idx_routines_trigger_state").on(table.triggerKind, table.state, table.pausedAt, table.deletedAt),
]);

export const SessionTabTable = sqliteTable("session_tabs", {
  id: text("id").primaryKey().notNull(),
  sessionId: text("session_id").notNull().references((): AnySQLiteColumn => SessionTable.id, {onDelete: 'cascade'}),
  ownership: text("ownership").notNull(),
  source: text("source").notNull(),
  targetId: text("target_id").notNull(),
  url: text("url").notNull(),
  data: text("data", {mode: 'json'}).notNull().default({}),
  createdAt: integer("created_at", {mode: 'timestamp'}).notNull().default(sql`(unixepoch())`),
  updatedAt: integer("updated_at", {mode: 'timestamp'}).notNull().default(sql`(unixepoch())`),
}, table => [
  uniqueIndex("idx_session_tabs_live_target").on(table.sessionId, table.targetId),
  index("idx_session_tabs_session_id").on(table.sessionId),
  index("idx_session_tabs_target_id").on(table.targetId),
]);

export const SessionTurnMemoryExtractionTable = sqliteTable("session_turn_memory_extractions", {
  sessionId: text("session_id").notNull().references((): AnySQLiteColumn => SessionTable.id, {onDelete: 'cascade'}),
  jsonlReadOffset: integer("jsonl_read_offset").notNull(),
  sessionRunId: integer("session_turn_id").notNull(),
  historyEntryId: text("history_entry_id").notNull(),
  historyJsonlOffset: integer("history_jsonl_offset").notNull().default(0),
  summary: text("summary").notNull(),
  files: text("files", {mode: 'json'}).notNull().default([]),
}, table => [
  primaryKey({columns: [table.sessionId, table.jsonlReadOffset]}),
]);

export const SessionTurnTable = sqliteTable("session_turns", {
  id: integer("id").primaryKey(),
  sessionId: text("session_id").notNull().references((): AnySQLiteColumn => SessionTable.id, {onDelete: 'cascade'}),
  userMessage: text("user_message", {mode: 'json'}).notNull(),
  finalAssistantMessage: text("final_assistant_message", {mode: 'json'}),
  filesChanged: text("files_changed", {mode: 'json'}).notNull().default([]),
  tokenUsage: text("token_usage", {mode: 'json'}).notNull(),
  startedAt: integer("started_at", {mode: 'timestamp'}).notNull(),
  lastMessageTimestamp: integer("last_message_timestamp", {mode: 'timestamp'}).notNull(),
  finishedAt: integer("finished_at", {mode: 'timestamp'}),
  abortedAt: integer("aborted_at", {mode: 'timestamp'}),
  abortReason: text("abort_reason", {mode: 'json'}),
  jsonlReadOffset: integer("jsonl_read_offset").notNull(),
  jsonlReadSize: integer("jsonl_read_size").notNull(),
  resumeAttempts: integer("resume_attempts").notNull().default(0),
  turnId: text("turn_id"),
  finalStartedAt: integer("final_started_at", {mode: 'timestamp_ms'}),
  bodyVersion: integer("body_version").notNull().default(0),
  steeringMessages: text("steering_messages", {mode: 'json'}).notNull().default([]),
  hasBody: integer("has_body", {mode: 'boolean'}).notNull().default(true),
  trailingMessages: text("trailing_messages", {mode: 'json'}).notNull().default([]),
  activityMessages: text("activity_messages", {mode: 'json'}),
}, table => [
  uniqueIndex("idx_session_turns_jsonl_range").on(table.sessionId, table.jsonlReadOffset),
  index("idx_session_turns_session_id").on(table.sessionId, table.id),
  uniqueIndex("idx_session_turns_turn_id").on(table.sessionId, table.turnId),
]);

export const SessionTable = sqliteTable("sessions", {
  id: text("id").primaryKey().notNull(),
  projectId: text("project_id").references((): AnySQLiteColumn => ProjectTable.id, {onDelete: 'set null'}),
  parentId: text("parent_id"),
  branchedFrom: text("branched_from").references((): AnySQLiteColumn => SessionTable.id, {onDelete: 'set null'}),
  title: text("title").notNull().default("New Session"),
  trigger: text("trigger", {mode: 'json'}),
  triggerIdempotencyKey: text("trigger_idempotency_key"),
  routineId: text("routine_id"),
  channelRouteKey: text("channel_route_key"),
  status: text("status").notNull().default("idle"),
  harnessId: text("harness_id").notNull().default("v1"),
  systemPrompt: text("system_prompt").notNull().default(""),
  model: text("model", {mode: 'json'}).notNull().default({}),
  permissionMode: text("permission_mode").notNull().default("guard"),
  permission: text("permission", {mode: 'json'}),
  contextWindow: text("context_window", {mode: 'json'}).notNull().default({}),
  queuedMessages: text("queued_messages", {mode: 'json'}).notNull().default([]),
  steeringMessages: text("steering_messages", {mode: 'json'}).notNull().default([]),
  cwd: text("cwd").notNull(),
  suspension: text("suspension", {mode: 'json'}),
  toolState: text("tool_state", {mode: 'json'}).notNull().default({}),
  activeTabTargetId: text("active_tab_target_id"),
  browserBinding: text("browser_binding", {mode: 'json'}),
  incognito: integer("incognito", {mode: 'boolean'}).notNull().default(false),
  ephemeral: integer("ephemeral", {mode: 'boolean'}).notNull().default(false),
  runtimeConfig: text("runtime_config", {mode: 'json'}).notNull().default({}),
  readAt: integer("read_at", {mode: 'timestamp'}).notNull().default(sql`(unixepoch())`),
  latestCompactionMessageOffset: integer("latest_compaction_message_offset").notNull().default(0),
  archivedAt: integer("archived_at", {mode: 'timestamp'}),
  pinnedAt: integer("pinned_at", {mode: 'timestamp'}),
  createdAt: integer("created_at", {mode: 'timestamp'}).notNull().default(sql`(unixepoch())`),
  updatedAt: integer("updated_at", {mode: 'timestamp'}).notNull().default(sql`(unixepoch())`),
  transcriptRevision: integer("transcript_revision").notNull().default(0),
  /** A rewind staged until the chat's next message (vendor/aux-daemon/stores/rewind.mjs): {version, boundary, priors}, or null. Device-local, like the files it put back. */
  stagedRewind: text("staged_rewind", {mode: 'json'}),
}, table => [
  index("idx_sessions_branched_from").on(table.branchedFrom),
  uniqueIndex("idx_sessions_channel_route_key").on(table.channelRouteKey),
  index("idx_sessions_ephemeral_updated").on(table.ephemeral, table.updatedAt),
  index("idx_sessions_parent").on(table.parentId),
  index("idx_sessions_project_archived").on(table.projectId, table.archivedAt, table.status),
  index("idx_sessions_project_status").on(table.projectId, table.status, table.updatedAt),
  index("idx_sessions_project_updated").on(table.projectId, table.updatedAt),
  index("idx_sessions_routine_id").on(table.routineId),
  index("idx_sessions_status").on(table.status),
  uniqueIndex("idx_sessions_routine_trigger_idempotency").on(table.routineId, table.triggerIdempotencyKey),
]);
