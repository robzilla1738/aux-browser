// Legacy routines become current local routines without inference or discarding their original rows on failure.
// Transcript/filesystem work precedes the final database transaction and is idempotent if a run is interrupted.
import {closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, realpathSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import {eq} from 'drizzle-orm';
import type {Bindings} from '../bindings.ts';
import type {Daemon} from '../daemon.ts';
import {RoutineTable, RoutineV1Table, SessionTable} from '../data/schema/state.ts';
import {chats} from '../namespaces/chat-stores.ts';
import {routineMemoryPath} from '../namespaces/routines.ts';
import {getNextRunAt, normalizeRRule} from '../services/schedule.ts';
import {ensureRoutineDeviceAsync} from './routine-device.ts';

type OldRoutine = typeof RoutineV1Table.$inferSelect;
type Message = Record<string, unknown> & {role?: string; content?: unknown; timestamp?: number};
const parsed = (text: string | null): unknown => text === null ? undefined : JSON.parse(text);
const textOf = (message: Message) => typeof message.content === 'string' ? message.content : Array.isArray(message.content)
  ? message.content.filter(part => part.type === 'text').map(part => part.text).join('') : typeof message.summary === 'string' ? message.summary : '';

/** Conversion is also retried on a version-20 home: an earlier failed row must not be stranded by the schema bump. */
export async function convertLegacyRoutines(daemon: Daemon, bindings: Bindings, accountId: number) {
  const database = bindings.stateDb(accountId), sessions = chats(daemon, bindings), taskRoot = daemon.data.paths.accountTaskRoot(accountId);
  const settings = await ensureRoutineDeviceAsync(bindings.settings(accountId));
  const oldRows = database.select().from(RoutineV1Table).orderBy(RoutineV1Table.createdAt, RoutineV1Table.id).all();
  let converted = 0;
  for (const old of oldRows) {
    try {
      const existing = database.select().from(RoutineTable).where(eq(RoutineTable.id, old.id)).get();
      if (existing) {
        database.transaction(tx => {
          if (existing.type === 'standalone' && existing.parentSessionId) tx.update(SessionTable)
            .set({trigger: {type: 'standalone-routine', routineId: old.id}}).where(eq(SessionTable.id, existing.parentSessionId)).run();
          tx.delete(RoutineV1Table).where(eq(RoutineV1Table.id, old.id)).run();
        });
        converted++;
        continue;
      }
      bindings.schema('sessionIdSchema').parse(old.id);
      if (!['cron', 'heartbeat'].includes(old.kind)) throw new Error(`Unknown legacy routine kind: ${old.kind}`);
      if (!['active', 'paused', 'completed', 'deleted'].includes(old.state)) throw new Error(`Unsupported legacy routine state: ${old.state}`);
      const runIds = (database.$client.prepare('SELECT id FROM sessions WHERE routine_id = ? ORDER BY created_at, id').all(old.id) as {id: string}[]).map(row => row.id);
      const firstRun = runIds[0] ? sessions.get(accountId, runIds[0]) : undefined;
      const creator = old.createdBySessionId ? sessions.get(accountId, old.createdBySessionId) : undefined;
      const fallback = firstRun ?? creator ?? (old.kind === 'heartbeat' && old.targetSessionId ? sessions.get(accountId, old.targetSessionId) : undefined);
      const model = parsed(old.model) ?? fallback?.model ?? settings.get('defaultModel');
      const permissionMode = old.permissionMode ?? fallback?.permissionMode ?? settings.get('defaultPermissionMode');
      const runtimeConfig = parsed(old.runtimeConfig) ?? fallback?.runtimeConfig ?? {};
      const browserBinding = parsed(old.browserBinding) ?? fallback?.browserBinding;
      const harnessId = fallback?.harnessId ?? 'v1';
      const parentId = old.kind === 'cron' ? `routine-${old.id}` : old.targetSessionId;
      if (!parentId) throw new Error('The heartbeat has no target chat.');
      let parent = sessions.get(accountId, parentId);
      if (!parent && old.kind === 'heartbeat') throw new Error('The heartbeat target chat is missing.');
      const trigger = parent?.trigger as {type?: string; routineId?: string} | undefined;
      if (parent && old.kind === 'cron' && (trigger?.type !== 'standalone-routine' || trigger.routineId !== old.id))
        throw new Error('The routine parent id belongs to another chat.');
      if (!parent) parent = sessions.insert(accountId, {id: parentId, title: old.name, projectId: old.projectId,
        model, permissionMode, runtimeConfig, browserBinding, harnessId, trigger: {type: 'standalone-routine', routineId: old.id}});
      if (['running', 'suspended'].includes(parent.status ?? '')) throw new Error('The routine parent chat is busy.');
      const rrule = legacyRule(old);
      const nextRun = getNextRunAt(rrule, new Date(), {timezone: old.timezone});
      const status = old.deletedAt !== null || old.state === 'deleted' ? 'deleted' : old.state === 'completed' || !nextRun
        || old.state === 'active' && !old.nextRunAt ? 'completed' : old.pausedAt !== null || old.state === 'paused' ? 'paused' : 'active';
      const slugFile = routineMemoryPath(taskRoot, old), idFile = path.join(taskRoot, 'memory', 'routines', old.id, 'MEMORY.md');
      const memoryFile = existsSync(slugFile) ? slugFile : existsSync(idFile) ? idFile : slugFile;
      const context = old.kind === 'heartbeat' ? (await sessions.listMessagesForAgentContext(accountId, parentId) as Message[]).map(textOf).join('\n\n').slice(-30_000) : '';
      const memory = daemon.boundary.sync(() => {
        ensureDirectory(taskRoot, path.dirname(memoryFile));
        if (!existsSync(memoryFile)) writeFileSync(memoryFile, `# ${old.name}\n\n${old.prompt}\n${context ? `\n${context}\n` : ''}`, {flag: 'wx', mode: 0o600});
        const fd = openSync(memoryFile, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        try {
          const stat = fstatSync(fd);
          if (!stat.isFile() || stat.nlink !== 1) throw new Error('The routine memory is not a regular private file.');
          return {text: old.kind === 'cron' ? readFileSync(fd, 'utf8') : '', dev: stat.dev, ino: stat.ino};
        } finally {
          closeSync(fd);
        }
      });
      const metadata: Record<string, unknown> = {memoryPath: memoryFile, origin: {type: 'user'}};
      if (creator) {
        const origin = (await sessions.listAllMessageRows(accountId, creator.id)).findLast(row => row.msg.role === 'user' && Number(row.msg.timestamp) <= old.createdAt * 1000);
        if (origin) metadata.origin = {type: 'session-message', sessionId: creator.id, messageId: origin.id};
      }
      if (old.kind === 'cron') {
        let rows = await sessions.listAllMessageRows(accountId, parentId);
        if (!rows.length) sessions.appendMessage(accountId, parentId, {role: 'user', content: old.prompt, timestamp: old.createdAt * 1000});
        const reports: string[] = [];
        for (const runId of runIds) {
          if (runId === parentId) continue;
          const report = (await sessions.listAllMessageRows(accountId, runId)).findLast(row => row.msg.role === 'assistant' && row.msg.stopReason !== 'aborted' && textOf(row.msg));
          if (!report) continue;
          const source = {sessionId: runId, messageId: report.id};
          const text = textOf(report.msg).replaceAll('./attachments/', `./attachments/${runId}/`);
          reports.push(text);
          rows = await sessions.listAllMessageRows(accountId, parentId);
          if (rows.some(row => JSON.stringify(row.msg.routineSource) === JSON.stringify(source))) continue;
          bindings.schema('sessionIdSchema').parse(runId);
          daemon.boundary.sync(() => {
            const source = path.join(taskRoot, 'sessions', runId, 'attachments');
            if (existsSync(source) && realpathSync(source) !== path.join(realpathSync(taskRoot), path.relative(taskRoot, source))) {
              throw new Error('The report attachment directory contains a link.');
            }
            const destination = path.join(taskRoot, 'sessions', parentId, 'attachments', runId);
            ensureDirectory(taskRoot, destination);
            copyAttachments(source, destination);
          });
          const at = new Date(Number(report.msg.timestamp) || old.updatedAt * 1000);
          await sessions.startLatestTurn(accountId, parentId, at);
          sessions.appendMessage(accountId, parentId, {...report.msg, content: [{type: 'text', text}], routineSource: source});
          sessions.finalizeLatestTurn(accountId, parentId, at);
        }
        rows = await sessions.listAllMessageRows(accountId, parentId);
        if ((rows.at(-1)?.msg.routineMigration as {id?: string} | undefined)?.id !== old.id) {
          const last = rows.at(-1), offset = last ? Number(last.id) + Buffer.byteLength(`${JSON.stringify(last.msg)}\n`) : 0;
          sessions.appendMessage(accountId, parentId, {role: 'compaction', timestamp: Date.now(), firstKeptEntryId: String(offset), routineMigration: {id: old.id},
            summary: `Routine: ${old.name}\nMemory: ${memoryFile}\nSchedule: ${rrule}\n\n${memory.text.slice(0, 20_000)}\n\n${reports.slice(-3).map(report => report.slice(-10_000)).join('\n\n')}`});
        }
        const compacted = await sessions.listMessagesForAgentContext(accountId, parentId) as Message[];
        if (compacted.length !== 1 || compacted[0]?.role !== 'compaction') throw new Error('The converted routine context must contain only its compaction.');
      }
      const prompt = old.triggerKind === 'event' ? `${old.prompt}\n\nCheck for matching events before acting: ${old.eventFilter ?? 'the original event condition'}.` : old.prompt;
      // Async transcript work must not publish a replacement or linked memory page as the converted routine's own.
      daemon.boundary.sync(() => {
        ensureDirectory(taskRoot, path.dirname(memoryFile));
        const stat = lstatSync(memoryFile);
        if (!stat.isFile() || stat.nlink !== 1 || stat.dev !== memory.dev || stat.ino !== memory.ino) throw new Error('The routine memory changed during conversion.');
      });
      database.transaction(tx => {
        tx.insert(RoutineTable).values({id: old.id, type: old.kind === 'cron' ? 'standalone' : 'child', environment: 'device', deviceId: String(settings.get('routineDeviceId')),
          name: old.name, prompt, rrule, parentSessionId: parentId, projectId: old.projectId, status, nextRunAt: status === 'active' ? nextRun?.toISOString() ?? null : null,
          pausedAt: old.pausedAt === null ? null : new Date(old.pausedAt * 1000), deletedAt: old.deletedAt === null ? null : new Date(old.deletedAt * 1000),
          createdAt: new Date(old.createdAt * 1000), updatedAt: new Date(old.updatedAt * 1000), metadata,
          sessionConfig: {model, permissionMode, runtimeConfig, browserBinding, harnessId}}).run();
        if (old.kind === 'cron') tx.update(SessionTable).set({trigger: {type: 'standalone-routine', routineId: old.id}}).where(eq(SessionTable.id, parentId)).run();
        for (const runId of runIds) if (runId !== parentId) tx.update(SessionTable).set({parentId}).where(eq(SessionTable.id, runId)).run();
        tx.delete(RoutineV1Table).where(eq(RoutineV1Table.id, old.id)).run();
      });
      converted++;
    } catch (error) {
      daemon.logger.warn('[RoutineV2Migration] Routine conversion failed; original retained', {accountId, routineId: old.id, error});
    }
  }
  return {converted, remaining: oldRows.length - converted};
}

function legacyRule(old: OldRoutine) {
  const at = new Date(old.runAt ?? old.nextRunAt ?? old.createdAt * 1000);
  if (!Number.isFinite(at.getTime())) throw new Error('Invalid legacy routine date.');
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {timeZone: old.timezone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit'})
    .formatToParts(at).map(part => [part.type, part.value]));
  const start = `DTSTART;TZID=${old.timezone}:${parts.year}${parts.month}${parts.day}T${parts.hour}${parts.minute}${parts.second}`;
  const rule = old.triggerKind === 'event' ? 'FREQ=HOURLY' : old.scheduleKind === 'once' ? 'FREQ=DAILY;COUNT=1' : old.rrule.replace(/^RRULE:/i, '');
  return normalizeRRule(`${start}\nRRULE:${rule}`, at, old.timezone);
}

/** A retry can reuse identical attachments, but never overwrite a different file or follow a link. */
function copyAttachments(source: string, destination: string) {
  if (!existsSync(source)) return;
  if (!lstatSync(source).isDirectory()) throw new Error('The report attachments are not a directory.');
  if (existsSync(destination) && !lstatSync(destination).isDirectory()) throw new Error('The copied attachments are not a directory.');
  mkdirSync(destination, {recursive: true, mode: 0o700});
  for (const name of readdirSync(source)) {
    const from = path.join(source, name), to = path.join(destination, name), stat = lstatSync(from);
    if (stat.isDirectory()) copyAttachments(from, to);
    else {
      if (!stat.isFile() || stat.nlink !== 1) throw new Error('A report attachment is not a regular private file.');
      const bytes = readFileSync(from, {flag: constants.O_RDONLY | constants.O_NOFOLLOW});
      if (existsSync(to)) {
        if (!lstatSync(to).isFile() || lstatSync(to).nlink !== 1 || !readFileSync(to, {flag: constants.O_RDONLY | constants.O_NOFOLLOW}).equals(bytes)) throw new Error('A copied report attachment changed.');
      } else writeFileSync(to, bytes, {flag: 'wx', mode: 0o600});
    }
  }
}

// Inspect every component before creating the next; recursive mkdir alone would follow an existing parent link.
function ensureDirectory(root: string, directory: string) {
  const relative = path.relative(root, directory);
  if (relative.startsWith('..') || path.isAbsolute(relative)) throw new Error('The routine directory escapes its task root.');
  let current = root;
  for (const part of relative.split(path.sep).filter(Boolean)) {
    current = path.join(current, part);
    if (!existsSync(current)) mkdirSync(current, {mode: 0o700});
    if (!lstatSync(current).isDirectory()) throw new Error('The routine directory is not a real folder.');
  }
}
