// Interactive Canvas / Artifacts store & direct agent tools (`canvas_create`, `canvas_update`, `canvas_list`, `canvas_read`).
//
// Artifacts persist atomically per chat under `<sessionDir>/canvas/artifacts/<id>.json` with full multi-turn version
// history, surgical or whole-content updates, unified diffs between versions, and non-destructive revert. Both agent
// tools and the `canvas.*` tRPC namespace share this store and emit `session:canvas-updated` over the daemon event bus.
import {randomBytes} from 'node:crypto';
import {mkdirSync, readdirSync, readFileSync, statSync} from 'node:fs';
import path from 'node:path';
import {Type} from 'typebox';
import {text, type Tool, type ToolContext, type ToolResult} from './common.ts';
import {applyEditsWithMeta, describeChange, sharedFileMutex, writeFileAtomicSync} from './files.ts';

export const CANVAS_KINDS = ['html', 'svg', 'markdown', 'react'] as const;
export type CanvasKind = (typeof CANVAS_KINDS)[number];
export type CanvasAuthor = 'agent' | 'user';
export type CanvasAction = 'created' | 'updated' | 'reverted';

export interface CanvasVersion {
  version: number;
  content: string;
  summary?: string | undefined;
  author: CanvasAuthor;
  createdAt: number;
  sizeBytes: number;
}

export interface CanvasVersionMeta {
  version: number;
  summary?: string | undefined;
  author: CanvasAuthor;
  createdAt: number;
  sizeBytes: number;
}

export interface CanvasArtifactRecord {
  schemaVersion: 1;
  id: string;
  sessionId: string;
  title: string;
  kind: CanvasKind;
  language?: string | undefined;
  currentVersion: number;
  createdAt: number;
  updatedAt: number;
  versions: CanvasVersion[];
}

export interface CanvasSummary {
  id: string;
  title: string;
  kind: CanvasKind;
  language?: string | undefined;
  currentVersion: number;
  versionCount: number;
  sizeBytes: number;
  createdAt: number;
  updatedAt: number;
}

export interface CanvasArtifactView {
  id: string;
  sessionId: string;
  title: string;
  kind: CanvasKind;
  language?: string | undefined;
  currentVersion: number;
  version: number;
  versionCount: number;
  content: string;
  summary?: string | undefined;
  author: CanvasAuthor;
  createdAt: number;
  updatedAt: number;
}

export interface CanvasDiffResult {
  artifactId: string;
  fromVersion: number;
  toVersion: number;
  diff: string;
  linesAdded: number;
  linesDeleted: number;
}

export interface CanvasUpdatedEvent {
  accountId: number;
  sessionId: string;
  artifactId: string;
  title: string;
  kind: CanvasKind;
  version: number;
  action: CanvasAction;
  updatedAt: number;
}

export interface CanvasStoreOptions {
  accountId?: number | undefined;
  sessionId?: string | undefined;
  write?: (<R>(work: () => R) => R) | undefined;
  onUpdated?: ((event: CanvasUpdatedEvent) => void) | undefined;
  afterEmit?: ((event: CanvasUpdatedEvent) => void) | undefined;
}

export interface CanvasToolsOptions extends CanvasStoreOptions {
  onSummaryChange?: ((summary: {count: number; latestId: string; latestTitle: string; latestKind: CanvasKind; latestVersion: number; updatedAt: number}) => void) | undefined;
}

const VALID_ID = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/;
const DEFAULT_LANGUAGE: Record<CanvasKind, string> = {
  html: 'html',
  svg: 'svg',
  markdown: 'markdown',
  react: 'tsx',
};

// Daemon-registered event bus emitters keyed by normalized taskHome prefix so agent tools emit `session:canvas-updated`
// directly onto the daemon bus without needing extra wiring through `engine/server.ts`.
const busEmitters = new Map<string, (event: CanvasUpdatedEvent) => void>();

export function registerCanvasEventEmitter(rootPrefix: string, emit: (event: CanvasUpdatedEvent) => void): () => void {
  const key = path.resolve(rootPrefix);
  busEmitters.set(key, emit);
  return () => {
    if (busEmitters.get(key) === emit) busEmitters.delete(key);
  };
}

function broadcastCanvasEvent(sessionDir: string, event: CanvasUpdatedEvent): void {
  const resolved = path.resolve(sessionDir);
  for (const [prefix, emit] of busEmitters) {
    if (resolved === prefix || resolved.startsWith(`${prefix}${path.sep}`)) {
      try {
        emit(event);
      } catch {
        // Never break a tool call on a bus emit error.
      }
    }
  }
}

export function normalizeCanvasId(rawId: string | undefined, fallbackTitle: string): string {
  if (rawId !== undefined) {
    const trimmed = rawId.trim();
    if (!VALID_ID.test(trimmed)) {
      throw new Error(`Invalid canvas artifact id ${JSON.stringify(rawId)}: use 1-80 letters, digits, ".", "_", or "-" starting with an alphanumeric character.`);
    }
    return trimmed;
  }
  const slug = fallbackTitle
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40) || 'artifact';
  return `${slug}-${randomBytes(3).toString('hex')}`;
}

function assertValidId(artifactId: string): string {
  const trimmed = artifactId.trim();
  if (!VALID_ID.test(trimmed)) {
    throw new Error(`Invalid canvas artifact id ${JSON.stringify(artifactId)}.`);
  }
  return trimmed;
}

function toView(record: CanvasArtifactRecord, targetVersion?: number): CanvasArtifactView {
  const requested = targetVersion ?? record.currentVersion;
  const entry = record.versions.find(v => v.version === requested);
  if (!entry) {
    throw new Error(`Canvas artifact "${record.id}" has no version ${requested} (available: 1..${record.currentVersion}).`);
  }
  return {
    id: record.id,
    sessionId: record.sessionId,
    title: record.title,
    kind: record.kind,
    ...(record.language ? {language: record.language} : {}),
    currentVersion: record.currentVersion,
    version: entry.version,
    versionCount: record.versions.length,
    content: entry.content,
    ...(entry.summary ? {summary: entry.summary} : {}),
    author: entry.author,
    createdAt: entry.createdAt,
    updatedAt: record.updatedAt,
  };
}

function toSummary(record: CanvasArtifactRecord): CanvasSummary {
  const latest = record.versions.find(v => v.version === record.currentVersion) ?? record.versions.at(-1);
  return {
    id: record.id,
    title: record.title,
    kind: record.kind,
    ...(record.language ? {language: record.language} : {}),
    currentVersion: record.currentVersion,
    versionCount: record.versions.length,
    sizeBytes: latest?.sizeBytes ?? 0,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  };
}

export function createCanvasStore(sessionDir: string, options: CanvasStoreOptions = {}) {
  const artifactsDir = path.join(path.resolve(sessionDir), 'canvas', 'artifacts');
  const write = options.write ?? (<R>(work: () => R) => work());
  const sessionId = options.sessionId ?? path.basename(path.resolve(sessionDir));
  const accountId = options.accountId ?? 0;

  const fileFor = (id: string) => path.join(artifactsDir, `${assertValidId(id)}.json`);

  const readRecord = (id: string): CanvasArtifactRecord | undefined => {
    const file = fileFor(id);
    if (!statSync(file, {throwIfNoEntry: false})?.isFile()) return undefined;
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8')) as CanvasArtifactRecord;
      if (parsed && typeof parsed === 'object' && Array.isArray(parsed.versions) && parsed.versions.length > 0) {
        return parsed;
      }
    } catch {
      return undefined;
    }
    return undefined;
  };

  const requireRecord = (id: string): CanvasArtifactRecord => {
    const record = readRecord(id);
    if (!record) throw new Error(`Canvas artifact not found: ${id}`);
    return record;
  };

  const persist = (record: CanvasArtifactRecord): void => {
    const file = fileFor(record.id);
    write(() => {
      mkdirSync(artifactsDir, {recursive: true});
      writeFileAtomicSync(file, `${JSON.stringify(record, null, 2)}\n`);
    });
  };

  const emitChange = (record: CanvasArtifactRecord, action: CanvasAction): void => {
    const event: CanvasUpdatedEvent = {
      accountId,
      sessionId: record.sessionId,
      artifactId: record.id,
      title: record.title,
      kind: record.kind,
      version: record.currentVersion,
      action,
      updatedAt: record.updatedAt,
    };
    if (options.onUpdated) options.onUpdated(event);
    else broadcastCanvasEvent(sessionDir, event);
    options.afterEmit?.(event);
  };

  return {
    list(): CanvasSummary[] {
      if (!statSync(artifactsDir, {throwIfNoEntry: false})?.isDirectory()) return [];
      const records: CanvasSummary[] = [];
      for (const entry of readdirSync(artifactsDir)) {
        if (!entry.endsWith('.json')) continue;
        const id = entry.slice(0, -'.json'.length);
        if (!VALID_ID.test(id)) continue;
        const rec = readRecord(id);
        if (rec) records.push(toSummary(rec));
      }
      return records.sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id));
    },

    get(artifactId: string, version?: number): CanvasArtifactView {
      return toView(requireRecord(artifactId), version);
    },

    versions(artifactId: string): {artifactId: string; title: string; kind: CanvasKind; currentVersion: number; versions: CanvasVersionMeta[]} {
      const record = requireRecord(artifactId);
      return {
        artifactId: record.id,
        title: record.title,
        kind: record.kind,
        currentVersion: record.currentVersion,
        versions: record.versions.map(({version, summary, author, createdAt, sizeBytes}) => ({
          version,
          ...(summary ? {summary} : {}),
          author,
          createdAt,
          sizeBytes,
        })),
      };
    },

    diff(artifactId: string, fromVersion: number, toVersion?: number): CanvasDiffResult {
      const record = requireRecord(artifactId);
      const targetTo = toVersion ?? record.currentVersion;
      const before = record.versions.find(v => v.version === fromVersion);
      const after = record.versions.find(v => v.version === targetTo);
      if (!before) throw new Error(`Canvas artifact "${record.id}" has no version ${fromVersion}.`);
      if (!after) throw new Error(`Canvas artifact "${record.id}" has no version ${targetTo}.`);
      const shown = `${record.id}.${record.language ?? DEFAULT_LANGUAGE[record.kind]}`;
      const change = describeChange(before.content, after.content, shown);
      return {
        artifactId: record.id,
        fromVersion,
        toVersion: targetTo,
        diff: change.diff,
        linesAdded: change.linesAdded,
        linesDeleted: change.linesDeleted,
      };
    },

    async create(input: {
      id?: string | undefined;
      title: string;
      kind: CanvasKind;
      content: string;
      language?: string | undefined;
      summary?: string | undefined;
      author?: CanvasAuthor | undefined;
    }): Promise<CanvasArtifactView> {
      const id = normalizeCanvasId(input.id, input.title);
      const file = fileFor(id);
      return sharedFileMutex.withLocks([file], () => {
        if (readRecord(id)) {
          throw new Error(`Canvas artifact "${id}" already exists. Use canvas_update to create a new version.`);
        }
        const now = Date.now();
        const language = input.language?.trim() || DEFAULT_LANGUAGE[input.kind];
        const summary = input.summary?.trim() || 'Initial version';
        const record: CanvasArtifactRecord = {
          schemaVersion: 1,
          id,
          sessionId,
          title: input.title.trim() || id,
          kind: input.kind,
          language,
          currentVersion: 1,
          createdAt: now,
          updatedAt: now,
          versions: [{
            version: 1,
            content: input.content,
            summary,
            author: input.author ?? 'agent',
            createdAt: now,
            sizeBytes: Buffer.byteLength(input.content, 'utf8'),
          }],
        };
        persist(record);
        emitChange(record, 'created');
        return toView(record);
      });
    },

    async update(input: {
      artifactId?: string | undefined;
      title?: string | undefined;
      kind?: CanvasKind | undefined;
      language?: string | undefined;
      content?: string | undefined;
      edits?: ReadonlyArray<{oldText: string; newText: string; replaceAll?: boolean}> | undefined;
      summary?: string | undefined;
      author?: CanvasAuthor | undefined;
    }): Promise<{view: CanvasArtifactView; diff?: CanvasDiffResult | undefined; created: boolean}> {
      const existingId = input.artifactId?.trim();
      if (!existingId || !readRecord(existingId)) {
        if (input.content === undefined) {
          throw new Error(existingId
            ? `Canvas artifact "${existingId}" not found. Provide content to create it, or call canvas_list to see existing ids.`
            : 'Provide content when creating a new canvas artifact.');
        }
        const created = await this.create({
          ...(existingId ? {id: existingId} : {}),
          title: input.title?.trim() || existingId || 'Untitled artifact',
          kind: input.kind ?? 'markdown',
          content: input.content,
          ...(input.language ? {language: input.language} : {}),
          ...(input.summary ? {summary: input.summary} : {}),
          author: input.author ?? 'agent',
        });
        return {view: created, created: true};
      }

      const file = fileFor(existingId);
      return sharedFileMutex.withLocks([file], () => {
        const record = requireRecord(existingId);
        const current = record.versions.find(v => v.version === record.currentVersion) ?? record.versions.at(-1)!;
        let nextContent: string;
        if (input.content !== undefined && input.edits?.length) {
          throw new Error('Provide either content or edits, not both.');
        }
        if (input.edits?.length) {
          nextContent = applyEditsWithMeta(current.content, input.edits, undefined, true).output;
        } else if (input.content !== undefined) {
          nextContent = input.content;
        } else {
          throw new Error('Provide content or edits to update a canvas artifact.');
        }

        const now = Date.now();
        const nextVersion = record.currentVersion + 1;
        const summary = input.summary?.trim();
        const nextEntry: CanvasVersion = {
          version: nextVersion,
          content: nextContent,
          ...(summary ? {summary} : {}),
          author: input.author ?? 'agent',
          createdAt: now,
          sizeBytes: Buffer.byteLength(nextContent, 'utf8'),
        };
        const updated: CanvasArtifactRecord = {
          ...record,
          title: input.title?.trim() || record.title,
          kind: input.kind ?? record.kind,
          language: input.language?.trim() || record.language,
          currentVersion: nextVersion,
          updatedAt: now,
          versions: [...record.versions, nextEntry],
        };
        persist(updated);
        emitChange(updated, 'updated');
        const shown = `${updated.id}.${updated.language ?? DEFAULT_LANGUAGE[updated.kind]}`;
        const change = describeChange(current.content, nextContent, shown);
        return {
          view: toView(updated),
          diff: {
            artifactId: updated.id,
            fromVersion: record.currentVersion,
            toVersion: nextVersion,
            diff: change.diff,
            linesAdded: change.linesAdded,
            linesDeleted: change.linesDeleted,
          },
          created: false,
        };
      });
    },

    async revert(artifactId: string, targetVersion: number, author: CanvasAuthor = 'user'): Promise<CanvasArtifactView> {
      const id = assertValidId(artifactId);
      const file = fileFor(id);
      return sharedFileMutex.withLocks([file], () => {
        const record = requireRecord(id);
        const target = record.versions.find(v => v.version === targetVersion);
        if (!target) {
          throw new Error(`Canvas artifact "${record.id}" has no version ${targetVersion} (available: 1..${record.currentVersion}).`);
        }
        const now = Date.now();
        const nextVersion = record.currentVersion + 1;
        const restored: CanvasVersion = {
          version: nextVersion,
          content: target.content,
          summary: `Reverted to v${targetVersion}`,
          author,
          createdAt: now,
          sizeBytes: target.sizeBytes,
        };
        const updated: CanvasArtifactRecord = {
          ...record,
          currentVersion: nextVersion,
          updatedAt: now,
          versions: [...record.versions, restored],
        };
        persist(updated);
        emitChange(updated, 'reverted');
        return toView(updated);
      });
    },
  };
}

export function createCanvasTools(context: ToolContext, options: CanvasToolsOptions = {}): Tool<any>[] {
  const store = createCanvasStore(context.taskDir, {
    ...(options.accountId !== undefined ? {accountId: options.accountId} : {}),
    ...(options.sessionId ? {sessionId: options.sessionId} : {}),
    write: options.write ?? context.write,
    ...(options.onUpdated ? {onUpdated: options.onUpdated} : {}),
    ...(options.onSummaryChange ? {
      afterEmit: event => {
        const count = store.list().length;
        options.onSummaryChange!({
          count,
          latestId: event.artifactId,
          latestTitle: event.title,
          latestKind: event.kind,
          latestVersion: event.version,
          updatedAt: event.updatedAt,
        });
      },
    } : {}),
  });

  const canvasCreate: Tool<{
    title: string;
    kind: CanvasKind;
    content: string;
    id?: string;
    language?: string;
    summary?: string;
  }> = {
    name: 'canvas_create',
    label: 'Create canvas artifact',
    description: 'Create an interactive versioned Canvas artifact in this chat (HTML, SVG, Markdown, or React/TSX/Tailwind component) shown live in the Canvas side panel on Desktop and iOS.',
    parameters: Type.Object({
      title: Type.String({minLength: 1, maxLength: 200, description: 'Short descriptive title for the artifact.'}),
      kind: Type.Union([Type.Literal('html'), Type.Literal('svg'), Type.Literal('markdown'), Type.Literal('react')], {
        description: 'Artifact format: "html", "svg", "markdown", or "react" (React/TSX + Tailwind).',
      }),
      content: Type.String({description: 'Full source content of the artifact.'}),
      id: Type.Optional(Type.String({description: 'Optional stable slug id (letters, digits, ".", "_", "-"). Auto-generated from title if omitted.'})),
      language: Type.Optional(Type.String({description: 'Optional language hint (e.g. "tsx", "html", "svg", "markdown").'})),
      summary: Type.Optional(Type.String({description: 'Short note describing this initial version.'})),
    }),
    async execute(_toolCallId, args): Promise<ToolResult> {
      const created = await store.create({
        id: args.id,
        title: args.title,
        kind: args.kind,
        content: args.content,
        language: args.language,
        summary: args.summary,
        author: 'agent',
      });
      return text(
        `Created canvas artifact "${created.title}" (id: ${created.id}, kind: ${created.kind}, v${created.version}, ${Buffer.byteLength(created.content, 'utf8')} bytes).`,
        {artifact: {id: created.id, title: created.title, kind: created.kind, version: created.version, versionCount: created.versionCount, updatedAt: created.updatedAt}},
      );
    },
  };

  const canvasUpdate: Tool<{
    id: string;
    content?: string;
    edits?: Array<{oldText: string; newText: string; replaceAll?: boolean}>;
    title?: string;
    summary?: string;
  }> = {
    name: 'canvas_update',
    label: 'Update canvas artifact',
    description: 'Create a new version of an existing Canvas artifact using either full `content` replacement or surgical `edits` (`{oldText, newText, replaceAll?}`), preserving full version history and diff.',
    parameters: Type.Object({
      id: Type.String({minLength: 1, description: 'Canvas artifact id to update.'}),
      content: Type.Optional(Type.String({description: 'Full replacement source content (omit when using `edits`).'})),
      edits: Type.Optional(Type.Array(Type.Object({
        oldText: Type.String({minLength: 1}),
        newText: Type.String(),
        replaceAll: Type.Optional(Type.Boolean()),
      }), {description: 'Targeted text replacements against the current version.'})),
      title: Type.Optional(Type.String({minLength: 1, maxLength: 200, description: 'Optional updated title.'})),
      summary: Type.Optional(Type.String({description: 'Short change summary for version history.'})),
    }),
    async execute(_toolCallId, args): Promise<ToolResult> {
      const {view, diff} = await store.update({
        artifactId: args.id,
        content: args.content,
        edits: args.edits,
        title: args.title,
        summary: args.summary,
        author: 'agent',
      });
      const stat = diff ? ` (+${diff.linesAdded} -${diff.linesDeleted})` : '';
      return text(
        `Updated canvas artifact "${view.title}" (id: ${view.id}, v${view.version}${stat}).${diff?.diff ? `\n\n${diff.diff}` : ''}`,
        {
          artifact: {id: view.id, title: view.title, kind: view.kind, version: view.version, versionCount: view.versionCount, updatedAt: view.updatedAt},
          ...(diff ? {diff: diff.diff, linesAdded: diff.linesAdded, linesDeleted: diff.linesDeleted} : {}),
        },
      );
    },
  };

  const canvasList: Tool<Record<string, never>> = {
    name: 'canvas_list',
    label: 'List canvas artifacts',
    description: 'List all interactive Canvas artifacts created in this chat with their ids, kinds, current version numbers, and sizes.',
    parameters: Type.Object({}),
    async execute(): Promise<ToolResult> {
      const artifacts = store.list();
      if (!artifacts.length) return text('No canvas artifacts in this chat yet.', {artifacts: []});
      const lines = artifacts.map(item => `- ${item.id} — "${item.title}" [${item.kind}] v${item.currentVersion} (${item.sizeBytes} bytes)`);
      return text(`Canvas artifacts (${artifacts.length}):\n${lines.join('\n')}`, {artifacts});
    },
  };

  const canvasRead: Tool<{id: string; version?: number; diff_from_version?: number}> = {
    name: 'canvas_read',
    label: 'Read canvas artifact',
    description: 'Read the full source of a Canvas artifact (latest or a specific historical `version`), optionally including a unified diff from `diff_from_version`.',
    parameters: Type.Object({
      id: Type.String({minLength: 1, description: 'Canvas artifact id.'}),
      version: Type.Optional(Type.Integer({minimum: 1, description: 'Specific version number to read (default: latest).'})),
      diff_from_version: Type.Optional(Type.Integer({minimum: 1, description: 'Optional earlier version number to diff against.'})),
    }),
    async execute(_toolCallId, args): Promise<ToolResult> {
      const view = store.get(args.id, args.version);
      const diff = args.diff_from_version !== undefined ? store.diff(args.id, args.diff_from_version, view.version) : undefined;
      const parts = [
        `# ${view.title} (${view.id}, ${view.kind}, v${view.version}/${view.currentVersion}, author: ${view.author})`,
        ...(view.summary ? [`Summary: ${view.summary}`] : []),
        '',
        view.content,
        ...(diff ? ['', `--- Diff v${diff.fromVersion} -> v${diff.toVersion} (+${diff.linesAdded} -${diff.linesDeleted}) ---`, diff.diff] : []),
      ];
      return text(parts.join('\n'), {
        artifact: view,
        ...(diff ? {diff} : {}),
      });
    },
  };

  return [canvasCreate, canvasUpdate, canvasList, canvasRead];
}
