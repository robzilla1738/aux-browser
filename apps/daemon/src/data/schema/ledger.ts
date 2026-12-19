// Typed SQLite tables used by the local stores.
import {type AnySQLiteColumn, blob, index, integer, sqliteTable, text, uniqueIndex} from 'drizzle-orm/sqlite-core';

export const USER_VERSION = 1;

export const ContextAwarenessBlobTable = sqliteTable("context_awareness_blobs", {
  id: text("id").primaryKey().notNull(),
  contentHash: text("content_hash").notNull(),
  content: blob("content", {mode: 'buffer'}).notNull(),
  redactedBytes: integer("redacted_bytes").notNull(),
  createdAt: integer("created_at").notNull(),
  lastSeenAt: integer("last_seen_at").notNull(),
  frameId: text("frame_id"),
  frameIndex: integer("frame_index"),
}, table => [
  index("idx_context_awareness_blobs_frame").on(table.frameId),
  uniqueIndex("idx_context_awareness_blobs_hash").on(table.contentHash),
  index("idx_context_awareness_blobs_last_seen").on(table.lastSeenAt),
]);

export const ContextAwarenessEventTable = sqliteTable("context_awareness_events", {
  id: text("id").primaryKey().notNull(),
  occurredAt: integer("occurred_at").notNull(),
  source: text("source").notNull(),
  kind: text("kind").notNull(),
  appName: text("app_name").notNull().default(""),
  bundleId: text("bundle_id").notNull().default(""),
  windowTitle: text("window_title").notNull().default(""),
  url: text("url"),
  domain: text("domain"),
  target: text("target", {mode: 'json'}).notNull().default({}),
  payload: text("payload", {mode: 'json'}).notNull(),
  blobId: text("blob_id").references((): AnySQLiteColumn => ContextAwarenessBlobTable.id, {onDelete: 'set null'}),
  sessionId: text("session_id"),
}, table => [
  index("idx_context_awareness_events_app").on(table.bundleId, table.occurredAt),
  index("idx_context_awareness_events_blob").on(table.blobId),
  index("idx_context_awareness_events_domain").on(table.domain, table.occurredAt),
  index("idx_context_awareness_events_occurred").on(table.occurredAt),
  index("idx_context_awareness_events_session").on(table.sessionId, table.occurredAt),
]);

export const ContextAwarenessFrameTable = sqliteTable("context_awareness_frames", {
  id: text("id").primaryKey().notNull(),
  content: blob("content", {mode: 'buffer'}).notNull(),
  memberCount: integer("member_count").notNull(),
  storedBytes: integer("stored_bytes").notNull(),
  createdAt: integer("created_at").notNull(),
});

export const ContextAwarenessSummaryTable = sqliteTable("context_awareness_summaries", {
  id: text("id").primaryKey().notNull(),
  kind: text("kind").notNull(),
  windowFrom: integer("window_from").notNull(),
  windowTo: integer("window_to").notNull(),
  createdAt: integer("created_at").notNull(),
  updatedAt: integer("updated_at").notNull(),
  title: text("title").notNull().default(""),
  description: text("description").notNull().default(""),
  body: text("body"),
  apps: text("apps", {mode: 'json'}).notNull().default([]),
  domains: text("domains", {mode: 'json'}).notNull().default([]),
  citations: text("citations", {mode: 'json'}).notNull().default([]),
  sourceIds: text("source_ids", {mode: 'json'}).notNull().default([]),
  status: text("status").notNull().default("pending"),
  error: text("error"),
  attemptCount: integer("attempt_count").notNull().default(0),
  availableAt: integer("available_at").notNull().default(0),
  leaseExpiresAt: integer("lease_expires_at"),
  model: text("model").notNull().default(""),
  inputTokens: integer("input_tokens").notNull().default(0),
  outputTokens: integer("output_tokens").notNull().default(0),
  durationMs: integer("duration_ms").notNull().default(0),
  digestedAt: integer("digested_at"),
}, table => [
  index("idx_context_awareness_summaries_lease").on(table.status, table.leaseExpiresAt),
  index("idx_context_awareness_summaries_ready").on(table.status, table.availableAt),
  index("idx_context_awareness_summaries_status").on(table.status, table.windowFrom),
  uniqueIndex("idx_context_awareness_summaries_unique_window").on(table.kind, table.windowFrom, table.windowTo),
  index("idx_context_awareness_summaries_window").on(table.kind, table.windowTo),
]);
