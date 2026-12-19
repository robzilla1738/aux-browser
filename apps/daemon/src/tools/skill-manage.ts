/* See THIRD_PARTY.md for applicable source credits. */
import {existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import {Type} from 'typebox';
import {stringify as stringifyYaml} from 'yaml';
import {
  FRONT_MATTER,
  readFrontmatter,
  Skills,
  slugifySkillFolderName,
  USER_SKILLS_PATH_PREFIX,
} from '../skills/skills.ts';
import {assertWithinDirectory} from '../skills/settings.ts';
import {
  appendLedgerEntry,
  diffSnapshots,
  readLedgerEntries,
  rollbackSkillMutation,
  snapshotSkillDirectory,
  type SkillLedgerActor,
} from '../skills/ledger.ts';
import {formatLintAdvisories, lintSkill} from '../skills/linter.ts';
import {recordSkillUsage} from '../skills/usage.ts';
import {text, type Tool, type ToolResult} from './common.ts';

/** Per-skill async FIFO lock keyed by canonical skill slug / folder path. */
export class SkillLockManager {
  readonly #tails = new Map<string, Promise<void>>();

  async withLock<R>(key: string, work: () => Promise<R> | R): Promise<R> {
    const previous = this.#tails.get(key) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>(resolve => { release = resolve; });
    const chain = previous.then(() => current);
    this.#tails.set(key, chain);
    await previous;
    try {
      return await work();
    } finally {
      release();
      if (this.#tails.get(key) === chain) this.#tails.delete(key);
    }
  }
}

export const sharedSkillLocks = new SkillLockManager();

/** Tracks which skills (and supporting files) were read in the current session/review for read-before-write enforcement. */
export class SkillReadTracker {
  readonly #read = new Set<string>();

  markRead(skillKey: string, relFile = 'SKILL.md'): void {
    const normalized = normalizeKey(skillKey);
    this.#read.add(`${normalized}:${normalizeRel(relFile)}`);
    if (relFile === 'SKILL.md') this.#read.add(normalized);
  }

  markFilePath(skillsDir: string, absoluteFile: string): void {
    const rel = path.relative(path.resolve(skillsDir), path.resolve(absoluteFile)).split(path.sep).join('/');
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return;
    const parts = rel.split('/');
    if (parts[0] === USER_SKILLS_PATH_PREFIX && parts.length >= 3) {
      const slug = parts[1]!;
      const inner = parts.slice(2).join('/');
      this.markRead(slug, inner);
    }
  }

  hasReadSkill(skillKey: string): boolean {
    const normalized = normalizeKey(skillKey);
    return this.#read.has(normalized) || this.#read.has(`${normalized}:SKILL.md`);
  }

  hasReadFile(skillKey: string, relFile: string): boolean {
    const normalized = normalizeKey(skillKey);
    const rel = normalizeRel(relFile);
    if (rel === 'SKILL.md') return this.hasReadSkill(normalized);
    return this.#read.has(`${normalized}:${rel}`);
  }
}

const normalizeKey = (value: string) => value.trim().toLowerCase();
const normalizeRel = (value: string) => value.replace(/\\/g, '/').replace(/^\.\/+/, '');

export interface SkillManageToolOptions {
  /** Root skills directory (`<accountTaskRoot>/skills`). */
  skillsDir: string;
  /** Optional shared lock manager (defaults to process-wide `sharedSkillLocks`). */
  locks?: SkillLockManager;
  /** Actor recorded in `.curator_ledger.jsonl`. */
  actor?: SkillLedgerActor;
  /** Chat / session identifier recorded in ledger entries. */
  sessionId?: string;
  /** When true (background reviews), existing skills MUST be read before patching or mutating files. */
  requireReadBeforeWrite?: boolean;
  /** Shared read tracker populated by `read_file` and `skill_manage(action: 'read')`. */
  readTracker?: SkillReadTracker;
  /** Write boundary wrapper (Daemon boundary `sync`). */
  write?: <R>(work: () => R) => R;
  /** Optional callback notified whenever a skill is created/updated/rolled back. */
  onMutated?: (info: {action: string; skillName: string; skillDir: string; ledgerEntryId: string}) => void;
}

export type SkillManageArgs = {
  action: 'create' | 'patch' | 'write_file' | 'remove_file' | 'read' | 'rollback';
  name?: string;
  description?: string;
  body?: string;
  old_text?: string;
  new_text?: string;
  file_path?: string;
  content?: string;
  keywords?: string[];
  url_patterns?: string[];
  summary?: string;
  entry_id?: string;
};

const SKILL_MANAGE_PARAMETERS = Type.Object({
  action: Type.Union([
    Type.Literal('create'),
    Type.Literal('patch'),
    Type.Literal('write_file'),
    Type.Literal('remove_file'),
    Type.Literal('read'),
    Type.Literal('rollback'),
  ]),
  name: Type.Optional(Type.String({description: 'Skill name or folder slug (targets user/<slug>).'})),
  description: Type.Optional(Type.String({description: 'Concise trigger description (required for create, optional update on patch).'})),
  body: Type.Optional(Type.String({description: 'Markdown instructions body for create or full-body patch.'})),
  old_text: Type.Optional(Type.String({description: 'Exact existing text in SKILL.md to replace (preferred for patch).'})),
  new_text: Type.Optional(Type.String({description: 'Replacement text for old_text in patch.'})),
  file_path: Type.Optional(Type.String({description: 'Relative path inside the skill folder (e.g. references/api.md or scripts/check.sh).'})),
  content: Type.Optional(Type.String({description: 'File content for write_file.'})),
  keywords: Type.Optional(Type.Array(Type.String())),
  url_patterns: Type.Optional(Type.Array(Type.String())),
  summary: Type.Optional(Type.String({description: 'Short description of why this edit was made (recorded in rollback ledger).'})),
  entry_id: Type.Optional(Type.String({description: 'Ledger entry id to roll back (for action="rollback"; defaults to latest).'})),
});

export const SKILL_MANAGE_DESCRIPTION =
  'Create, read, patch, attach supporting files (`references/`, `scripts/`), remove supporting files, or roll back user procedural skills under `skills/user/`. ' +
  'Prefer patching an existing class-level umbrella skill over creating narrow one-off skills. Respects user-locked skills and records SHA-256 rollback backups.';

function isSkillLocked(skillFile: string): boolean {
  if (!existsSync(skillFile)) return false;
  try {
    const meta = readFrontmatter(readFileSync(skillFile, 'utf8'));
    return meta?.locked === true || (meta?.metadata as {locked?: unknown} | undefined)?.locked === true;
  } catch {
    return false;
  }
}

function buildSkillMarkdown(input: {
  name: string;
  description: string;
  body: string;
  keywords?: string[] | undefined;
  urlPatterns?: string[] | undefined;
  existingMeta?: Record<string, unknown> | null | undefined;
}): string {
  const existing = {...(input.existingMeta ?? {})};
  const existingAuto = existing.autoInject && typeof existing.autoInject === 'object'
    ? {...(existing.autoInject as Record<string, unknown>)}
    : {};
  const keywords = input.keywords ?? (Array.isArray(existingAuto.keywords) ? existingAuto.keywords : undefined);
  const urls = input.urlPatterns ?? (Array.isArray(existingAuto.url) ? existingAuto.url : undefined);
  if (keywords && keywords.length) existingAuto.keywords = keywords;
  else delete existingAuto.keywords;
  if (urls && urls.length) existingAuto.url = urls;
  else delete existingAuto.url;

  const meta: Record<string, unknown> = {
    ...existing,
    name: input.name.trim(),
    description: input.description.trim(),
  };
  if (Object.keys(existingAuto).length) meta.autoInject = existingAuto;
  else delete meta.autoInject;
  if (urls && urls.length) meta.siteSpecific = true;

  return `---\n${stringifyYaml(meta).trimEnd()}\n---\n${input.body.trim()}\n`;
}

function validateSupportingPath(skillFolder: string, relFile: string): {rel: string; full: string} {
  const cleaned = normalizeRel(relFile.trim());
  if (!cleaned || cleaned.startsWith('/') || cleaned.includes('\0')) {
    throw new Error(`Invalid supporting file path: ${relFile}`);
  }
  const parts = cleaned.split('/');
  if (parts.some(segment => !segment || segment === '.' || segment === '..' || segment.startsWith('.'))) {
    throw new Error(`Supporting file path cannot traverse directories or write dot-files: ${relFile}`);
  }
  const full = path.resolve(skillFolder, cleaned);
  assertWithinDirectory(skillFolder, full);
  return {rel: cleaned, full};
}

export function createSkillManageTool(options: SkillManageToolOptions): Tool<SkillManageArgs> {
  const locks = options.locks ?? sharedSkillLocks;
  const actor: SkillLedgerActor = options.actor ?? 'agent';
  const tracker = options.readTracker ?? new SkillReadTracker();
  const write = options.write ?? (<R>(work: () => R) => work());
  const userRoot = path.join(options.skillsDir, USER_SKILLS_PATH_PREFIX);

  const resolveUserSkill = (name: string) => {
    const slug = slugifySkillFolderName(name);
    const skillFolder = path.join(userRoot, slug);
    assertWithinDirectory(userRoot, skillFolder);
    const skillFile = path.join(skillFolder, 'SKILL.md');
    const relSkillDir = `${USER_SKILLS_PATH_PREFIX}/${slug}`;
    return {slug, skillFolder, skillFile, relSkillDir};
  };

  return {
    name: 'skill_manage',
    label: 'Manage skill',
    description: SKILL_MANAGE_DESCRIPTION,
    parameters: SKILL_MANAGE_PARAMETERS,
    async execute(_toolCallId, args): Promise<ToolResult> {
      if (args.action === 'rollback') {
        const resolvedSkillsDir = path.resolve(options.skillsDir);
        const preEntries = readLedgerEntries(options.skillsDir, {skillName: args.name});
        const preTarget = args.entry_id
          ? preEntries.find(entry => entry.id === args.entry_id)
          : preEntries.find(entry => entry.action !== 'rollback');
        const targetSlug = args.name
          ? slugifySkillFolderName(args.name)
          : preTarget
            ? path.posix.basename(preTarget.skillDir.replace(/\\/g, '/'))
            : '__rollback__';
        const lockKey = `${resolvedSkillsDir}:${targetSlug}`;
        return locks.withLock(lockKey, () => {
          const currentEntries = readLedgerEntries(options.skillsDir, {skillName: args.name});
          const target = args.entry_id
            ? currentEntries.find(entry => entry.id === args.entry_id)
            : currentEntries.find(entry => entry.action !== 'rollback');
          if (actor !== 'user' && target) {
            const targetFolder = path.resolve(resolvedSkillsDir, target.skillDir);
            const targetSkillFile = path.join(targetFolder, 'SKILL.md');
            if (isSkillLocked(targetSkillFile)) {
              throw new Error(
                `Skill "${target.skillName}" is locked by the user (locked: true in front matter) and cannot be modified automatically.`,
              );
            }
          }
          const result = rollbackSkillMutation(options.skillsDir, {
            entryId: args.entry_id,
            skillName: args.name,
            actor,
            sessionId: options.sessionId,
            write,
          });
          Skills.clearSharedCache();
          options.onMutated?.({
            action: 'rollback',
            skillName: result.skillName,
            skillDir: result.skillDir,
            ledgerEntryId: result.rollbackLedgerId,
          });
          return text(
            `Rolled back ${result.rolledBackEntryId} on skill "${result.skillName}". `
            + `Restored ${result.restoredFiles.length} file(s), removed ${result.removedFiles.length} file(s). `
            + `(rollback entry: ${result.rollbackLedgerId})`,
            {...result},
          );
        });
      }

      if (!args.name?.trim()) throw new Error(`skill_manage action "${args.action}" requires \`name\`.`);
      const {slug, skillFolder, skillFile, relSkillDir} = resolveUserSkill(args.name);
      const lockKey = `${path.resolve(options.skillsDir)}:${slug}`;

      if (args.action === 'read') {
        if (!existsSync(skillFile)) {
          return {...text(`Error: user skill "${args.name}" not found at ${relSkillDir}/SKILL.md.`), isError: true};
        }
        const target = args.file_path
          ? validateSupportingPath(skillFolder, args.file_path)
          : {rel: 'SKILL.md', full: skillFile};
        if (!existsSync(target.full) || !statSync(target.full).isFile()) {
          return {...text(`Error: file not found in skill "${args.name}": ${target.rel}`), isError: true};
        }
        const content = readFileSync(target.full, 'utf8');
        tracker.markRead(slug, target.rel);
        tracker.markRead(args.name, target.rel);
        recordSkillUsage(skillFolder, slug, {kind: 'load'}, write);
        return text(content, {skillName: args.name, slug, file: target.rel, locked: isSkillLocked(skillFile)});
      }

      return locks.withLock(lockKey, () => {
        const enforceReadFirst = (relFile = 'SKILL.md') => {
          if (!options.requireReadBeforeWrite) return;
          const ok = tracker.hasReadFile(slug, relFile) || tracker.hasReadFile(args.name!, relFile);
          if (!ok) {
            throw new Error(
              `Read-before-write required: read "${args.name}" (${relFile}) with skill_manage(action: "read") or read_file before modifying it.`,
            );
          }
        };

        const enforceUnlocked = () => {
          if (isSkillLocked(skillFile)) {
            throw new Error(
              `Skill "${args.name}" is locked by the user (locked: true in front matter) and cannot be modified automatically.`,
            );
          }
        };

        const commitWithLedger = (
          action: 'create' | 'patch' | 'write_file' | 'remove_file',
          skillDisplayName: string,
          mutate: () => string,
        ): ToolResult => {
          const beforeAll = snapshotSkillDirectory(options.skillsDir, skillFolder, write);
          const message = mutate();
          const afterAll = snapshotSkillDirectory(options.skillsDir, skillFolder, write);
          const diff = diffSnapshots(beforeAll, afterAll);
          const entry = appendLedgerEntry(
            options.skillsDir,
            {
              action,
              skillName: skillDisplayName,
              skillDir: relSkillDir,
              actor,
              ...(options.sessionId ? {sessionId: options.sessionId} : {}),
              ...(args.summary ? {summary: args.summary} : {}),
              before: diff.before,
              after: diff.after,
            },
            write,
          );
          recordSkillUsage(skillFolder, skillDisplayName, {kind: 'mutate'}, write);
          Skills.clearSharedCache();
          const lint = lintSkill(skillFolder);
          const advisories = formatLintAdvisories(lint);
          options.onMutated?.({
            action,
            skillName: skillDisplayName,
            skillDir: relSkillDir,
            ledgerEntryId: entry.id,
          });
          const output = [message, `Ledger entry: ${entry.id}`, advisories].filter(Boolean).join('\n\n');
          return text(output, {
            action,
            skillName: skillDisplayName,
            slug,
            skillDir: relSkillDir,
            ledgerEntryId: entry.id,
            lint,
          });
        };

        if (args.action === 'create') {
          if (existsSync(skillFile)) {
            throw new Error(`User skill "${args.name}" already exists at ${relSkillDir}/SKILL.md. Read and use action="patch" to update it.`);
          }
          if (!args.description?.trim()) throw new Error('create requires a non-empty `description`.');
          if (!args.body?.trim()) throw new Error('create requires a non-empty `body`.');
          const content = buildSkillMarkdown({
            name: args.name!,
            description: args.description,
            existingMeta: {auxCreatedBy: actor},
            body: args.body,
            keywords: args.keywords,
            urlPatterns: args.url_patterns,
          });
          return commitWithLedger('create', args.name!.trim(), () => {
            write(() => {
              mkdirSync(skillFolder, {recursive: true});
              writeFileSync(skillFile, content, 'utf8');
            });
            tracker.markRead(slug, 'SKILL.md');
            tracker.markRead(args.name!, 'SKILL.md');
            return `Created user skill "${args.name!.trim()}" at ${relSkillDir}/SKILL.md.`;
          });
        }

        if (!existsSync(skillFile)) {
          throw new Error(`User skill "${args.name}" does not exist at ${relSkillDir}/SKILL.md. Use action="create" to create a new skill.`);
        }
        enforceUnlocked();

        const existingRaw = readFileSync(skillFile, 'utf8');
        const existingMeta = readFrontmatter(existingRaw);
        const displayName = typeof existingMeta?.name === 'string' && existingMeta.name.trim() ? existingMeta.name.trim() : args.name!.trim();

        if (args.action === 'patch') {
          enforceReadFirst('SKILL.md');
          let nextContent: string;
          if (args.old_text !== undefined) {
            if (args.new_text === undefined) throw new Error('patch with `old_text` also requires `new_text`.');
            const firstIdx = existingRaw.indexOf(args.old_text);
            if (firstIdx === -1) {
              throw new Error(`patch failed: \`old_text\` was not found in ${relSkillDir}/SKILL.md.`);
            }
            if (existingRaw.indexOf(args.old_text, firstIdx + args.old_text.length) !== -1) {
              throw new Error(`patch failed: \`old_text\` matched multiple locations in ${relSkillDir}/SKILL.md; provide more context.`);
            }
            nextContent = existingRaw.slice(0, firstIdx) + args.new_text + existingRaw.slice(firstIdx + args.old_text.length);
            if (args.description !== undefined || args.keywords !== undefined || args.url_patterns !== undefined) {
              const matched = nextContent.match(FRONT_MATTER);
              const meta = readFrontmatter(nextContent) ?? existingMeta ?? {};
              const bodyPart = matched ? matched[2]! : nextContent;
              nextContent = buildSkillMarkdown({
                name: displayName,
                description: args.description ?? (typeof meta.description === 'string' ? meta.description : ''),
                body: bodyPart,
                keywords: args.keywords,
                urlPatterns: args.url_patterns,
                existingMeta: meta,
              });
            }
          } else if (args.body !== undefined || args.description !== undefined || args.keywords !== undefined || args.url_patterns !== undefined) {
            const matched = existingRaw.match(FRONT_MATTER);
            const currentBody = matched ? matched[2]! : existingRaw;
            const currentDesc = typeof existingMeta?.description === 'string' ? existingMeta.description : '';
            nextContent = buildSkillMarkdown({
              name: displayName,
              description: args.description ?? currentDesc,
              body: args.body ?? currentBody,
              keywords: args.keywords,
              urlPatterns: args.url_patterns,
              existingMeta,
            });
          } else {
            throw new Error('patch requires either (`old_text` + `new_text`) or at least one of `body`, `description`, `keywords`, `url_patterns`.');
          }
          if (nextContent === existingRaw) {
            return text(`No changes applied to "${displayName}" (content unchanged).`, {skillName: displayName, unchanged: true});
          }
          return commitWithLedger('patch', displayName, () => {
            write(() => writeFileSync(skillFile, nextContent, 'utf8'));
            return `Patched skill "${displayName}" (${relSkillDir}/SKILL.md).`;
          });
        }

        if (args.action === 'write_file') {
          if (!args.file_path?.trim()) throw new Error('write_file requires `file_path`.');
          if (args.content === undefined) throw new Error('write_file requires `content`.');
          const {rel, full} = validateSupportingPath(skillFolder, args.file_path);
          if (rel === 'SKILL.md') {
            throw new Error('Use action="patch" to update SKILL.md instead of write_file.');
          }
          enforceReadFirst(existsSync(full) ? rel : 'SKILL.md');
          const existed = existsSync(full);
          return commitWithLedger('write_file', displayName, () => {
            write(() => {
              mkdirSync(path.dirname(full), {recursive: true});
              writeFileSync(full, args.content!, 'utf8');
            });
            tracker.markRead(slug, rel);
            return `${existed ? 'Updated' : 'Created'} ${relSkillDir}/${rel}.`;
          });
        }

        if (args.action === 'remove_file') {
          if (!args.file_path?.trim()) throw new Error('remove_file requires `file_path`.');
          const {rel, full} = validateSupportingPath(skillFolder, args.file_path);
          if (rel === 'SKILL.md') {
            throw new Error('Cannot remove SKILL.md via remove_file. Use rollback to undo a newly created skill.');
          }
          enforceReadFirst(rel);
          if (!existsSync(full) || !statSync(full).isFile()) {
            throw new Error(`File not found in skill "${displayName}": ${rel}`);
          }
          return commitWithLedger('remove_file', displayName, () => {
            write(() => rmSync(full, {force: true}));
            return `Removed ${relSkillDir}/${rel}.`;
          });
        }

        throw new Error(`Unsupported skill_manage action: ${String(args.action)}`);
      });
    },
  };
}
