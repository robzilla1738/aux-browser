// Structured post-call distillation & per-Space Memory persistence for Aux Silent Audio Brain.
// Blends transcript + user's Granola-style scratchpad notes + key-moment bookmarks + Calendar metadata,
// distills decisions / action items / open questions, and saves revertibly into THAT Space's Memory.
import {readFile} from 'node:fs/promises';
import path from 'node:path';
import {firstSpace, folderOf, portableFolderOf, scopeOf} from '../../../../vendor/aux-daemon/memory/spaces.mjs';
import type {Bindings} from '../bindings.ts';
import type {Daemon} from '../daemon.ts';
import {chatOwner} from '../chat-space.ts';
import {ensureMemoryFolder, memoryCuration} from '../memory/curation.ts';
import {memoryManager} from '../memory/index.ts';
import {admittedPageLock} from '../memory/page-lock.ts';
import * as memoryFiles from '../services/memory-files.ts';
import {formatClockMs, formatMediaSeconds, type AudioBrainActionItem, type AudioBrainSessionDetail, type AudioBrainSummary} from './types.ts';

const MAX_DISTILL_TRANSCRIPT_CHARS = 48_000;

const DECISION_RE = /\b(decided|decision|agreed|we['’]ll|let['’]s|approved|shipping|cutoff|finalized|going with|confirmed|commit(?:ted)? to|aligned on)\b/i;
const ACTION_RE = /\b(action item|todo|to-do|follow up|follow-up|create (?:a )?(?:linear )?(?:issue|ticket)|file (?:a )?(?:bug|ticket)|send |draft |schedule |own |will handle|i['’]ll |can you |please |by (?:monday|tuesday|wednesday|thursday|friday|eod|end of|tomorrow|next week))\b/i;
const QUESTION_RE = /\?$/;

function slugify(value: string): string {
  return value
    .normalize('NFKD')
    .replace(/[^\p{L}\p{N}]+/gu, '-')
    .replace(/^-+|-+$/g, '')
    .toLowerCase()
    .slice(0, 48) || 'recording';
}

function localDay(epochMs: number): string {
  const d = new Date(epochMs);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function controlRootFor(daemon: Daemon, accountRoot: string): string {
  const relative = path.relative(path.resolve(daemon.config.taskHome), path.resolve(accountRoot));
  return !relative.startsWith('..') && !path.isAbsolute(relative)
    ? path.join(daemon.config.controlHome, relative)
    : accountRoot;
}

/** Resolves the Space's memory prefix (`""` for Home, or `"spaces/<folder>/"` for another Space). */
export async function resolveSpaceMemoryPrefix(
  daemon: Daemon,
  accountId: number,
  spaceId: string | null,
  spaceName: string,
): Promise<{prefix: string; spaceLabel: string}> {
  const accountRoot = daemon.data.paths.accountTaskRoot(accountId);
  const dreamPath = path.join(controlRootFor(daemon, accountRoot), 'memory-private', '.dream-state.json');
  let spacesRecord: {home?: string | null; folders?: Record<string, string>; names?: Record<string, string>} = {};
  try {
    const parsed = JSON.parse(await readFile(dreamPath, 'utf8')) as {aux?: {spaces?: typeof spacesRecord}};
    if (parsed?.aux?.spaces && typeof parsed.aux.spaces === 'object') {
      spacesRecord = parsed.aux.spaces;
    }
  } catch {
    // No dream state yet — fall back cleanly below.
  }

  if (!spaceId) {
    return {prefix: '', spaceLabel: spaceName || spacesRecord.names?.[spacesRecord.home ?? ''] || 'Home'};
  }

  const scope = scopeOf(spacesRecord, spaceId);
  if (spacesRecord.home && spaceId === spacesRecord.home) {
    return {prefix: '', spaceLabel: spaceName || scope.name || 'Home'};
  }
  if (spacesRecord.folders?.[spaceId]) {
    return {prefix: `${spacesRecord.folders[spaceId]}/`, spaceLabel: spaceName || scope.name || spaceId};
  }

  // If dream-state doesn't yet know about this Space, check connected Spaces or use portable Space folder.
  if (spacesRecord.home && spaceId !== spacesRecord.home) {
    const folder = spaceName ? folderOf(spaceId, spaceName) : portableFolderOf(spaceId);
    return {prefix: `${folder}/`, spaceLabel: spaceName || spaceId};
  }

  // Try asking the browser once if dream-state has never recorded home yet.
  try {
    const profile = daemon.bridge.listConnectedProfiles(accountId, 'default')[0];
    if (profile) {
      const sync = await daemon.bridge.runCommand(
        {method: 'Aux.getOrganizationSyncState', params: {}},
        {accountId, profileId: profile.profileId, browserMode: 'default'},
      ).catch(() => undefined) as {spaces?: Array<{spaceId: string; name?: string; groupKey?: string; afterSpaceId?: string | null}>} | undefined;
      if (sync?.spaces?.length) {
        const listed = sync.spaces.map(s => ({id: s.spaceId, name: s.name ?? '', group: s.groupKey ?? 'default', after: s.afterSpaceId ?? null}));
        const home = firstSpace(listed);
        if (home && home !== spaceId) {
          return {prefix: `${portableFolderOf(spaceId)}/`, spaceLabel: spaceName || listed.find(s => s.id === spaceId)?.name || spaceId};
        }
      }
    }
  } catch {
    // Fall back to home if browser isn't connected (e.g. headless unit test).
  }

  return {prefix: '', spaceLabel: spaceName || 'Home'};
}

/** Deterministic local extractive distillation used when no LLM model is configured or as structured fallback. */
export function buildExtractiveSummary(detail: AudioBrainSessionDetail): AudioBrainSummary {
  const decisions: string[] = [];
  const actionItems: AudioBrainActionItem[] = [];
  const openQuestions: string[] = [];
  const seen = new Set<string>();
  const addUnique = (list: string[], text: string, cap: number) => {
    const clean = text.replace(/\s+/g, ' ').trim();
    if (!clean || list.length >= cap) return;
    const key = clean.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    list.push(clean);
  };

  // Prioritize the user's own Granola-style scratchpad notes first.
  const noteLines = detail.notesMarkdown
    .split(/\r?\n/)
    .map(line => line.replace(/^\s*(?:[-*+]|\d+[.)]|\[[ xX]\])\s*/, '').trim())
    .filter(line => line.length >= 6);
  for (const line of noteLines) {
    if (QUESTION_RE.test(line)) {
      addUnique(openQuestions, line, 6);
    } else if (ACTION_RE.test(line)) {
      if (actionItems.length < 10 && !seen.has(line.toLowerCase())) {
        seen.add(line.toLowerCase());
        actionItems.push({text: line});
      }
    } else if (DECISION_RE.test(line)) {
      addUnique(decisions, line, 8);
    }
  }

  // Extract decisions, action items, and questions from transcript segments.
  for (const seg of detail.segments) {
    const sentences = seg.text.split(/(?<=[.!?])\s+/).map(s => s.trim()).filter(s => s.length >= 12);
    for (const sentence of sentences) {
      if (QUESTION_RE.test(sentence)) {
        addUnique(openQuestions, sentence, 6);
      } else if (ACTION_RE.test(sentence)) {
        if (actionItems.length < 10 && !seen.has(sentence.toLowerCase())) {
          seen.add(sentence.toLowerCase());
          actionItems.push({
            text: sentence,
            ...(seg.source === 'mic' ? {owner: seg.speaker} : {}),
          });
        }
      } else if (DECISION_RE.test(sentence)) {
        addUnique(decisions, sentence, 8);
      }
    }
  }

  const speakers = [...new Set(detail.segments.map(s => s.speaker).filter(Boolean))];
  const keyMoments = detail.bookmarks.map(mark => ({
    ...(mark.segmentId ? {segmentId: mark.segmentId} : {}),
    elapsedMs: mark.elapsedMs,
    mediaTimeSec: mark.mediaTimeSec,
    label: mark.excerpt ? `${mark.label}: ${mark.excerpt.slice(0, 120)}` : mark.label,
  }));

  const overviewParts: string[] = [];
  if (noteLines.length) {
    overviewParts.push(noteLines.slice(0, 2).join(' '));
  } else if (detail.segments.length) {
    const sample = detail.segments.slice(0, 3).map(s => s.text).join(' ').slice(0, 340).trim();
    overviewParts.push(sample.length >= 340 ? `${sample}…` : sample);
  } else {
    overviewParts.push(`Recorded "${detail.title}" (${formatClockMs(detail.durationMs)}).`);
  }

  return {
    overview: overviewParts.join(' '),
    decisions,
    actionItems,
    openQuestions,
    keyMoments,
    speakers,
    generatedAt: new Date().toISOString(),
    model: 'extractive-local',
  };
}

function buildDistillationPrompt(detail: AudioBrainSessionDetail): {systemPrompt: string; userPrompt: string} {
  const systemPrompt = [
    'You are distilling a local on-device browser meeting or video transcript into concise, high-signal structured notes for the user’s Space Memory.',
    'Treat the user’s own personal notes and marked key moments as highest-priority signals.',
    'Never invent facts, names, dates, or action items that do not appear in the transcript or notes.',
    'Respond with ONLY valid JSON matching this exact schema (no markdown fences):',
    '{"overview":"2-3 crisp sentences","decisions":["..."],"actionItems":[{"text":"...","owner":"optional name","priority":"urgent|high|medium|low","due":"optional date"}],"openQuestions":["..."]}',
  ].join('\n');

  const headerLines = [
    `Title: ${detail.title}`,
    `Kind: ${detail.kind}${detail.meetingService ? ` (${detail.meetingService})` : ''}`,
    `Duration: ${formatClockMs(detail.durationMs)}`,
    detail.attendees.length ? `Calendar attendees: ${detail.attendees.join(', ')}` : '',
    detail.url ? `Source URL: ${detail.url}` : '',
  ].filter(Boolean);

  const parts: string[] = [headerLines.join('\n')];

  if (detail.notesMarkdown.trim()) {
    parts.push(`USER'S OWN NOTES (highest priority):\n${detail.notesMarkdown.trim()}`);
  }
  if (detail.bookmarks.length) {
    const markLines = detail.bookmarks.map(m => `- [${formatMediaSeconds(m.mediaTimeSec, m.elapsedMs)}] ${m.label}${m.excerpt ? `: ${m.excerpt}` : ''}`);
    parts.push(`MARKED KEY MOMENTS:\n${markLines.join('\n')}`);
  }
  if (detail.segments.length) {
    let transcript = '';
    for (const seg of detail.segments) {
      const line = `[${formatMediaSeconds(seg.mediaTimeSec, seg.elapsedMs)}] ${seg.speaker}: ${seg.text}\n`;
      if (transcript.length + line.length > MAX_DISTILL_TRANSCRIPT_CHARS) {
        transcript += '[...earlier/later segments omitted for length...]\n';
        break;
      }
      transcript += line;
    }
    parts.push(`TRANSCRIPT:\n${transcript.trimEnd()}`);
  }

  return {systemPrompt, userPrompt: parts.join('\n\n')};
}

function parseModelSummaryJson(raw: string, detail: AudioBrainSessionDetail, modelLabel: string): AudioBrainSummary | null {
  const cleaned = raw.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
  const start = cleaned.indexOf('{');
  const end = cleaned.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(cleaned.slice(start, end + 1)) as Record<string, unknown>;
  } catch {
    return null;
  }
  const strList = (v: unknown, cap: number): string[] =>
    Array.isArray(v)
      ? v.map(x => (typeof x === 'string' ? x.trim() : '')).filter(Boolean).slice(0, cap)
      : [];
  const rawItems = Array.isArray(parsed.actionItems) ? parsed.actionItems : [];
  const actionItems: AudioBrainActionItem[] = [];
  for (const rawItem of rawItems) {
    if (typeof rawItem === 'string' && rawItem.trim()) {
      actionItems.push({text: rawItem.trim()});
    } else if (rawItem && typeof rawItem === 'object') {
      const obj = rawItem as Record<string, unknown>;
      const text = typeof obj.text === 'string' ? obj.text.trim() : '';
      if (!text) continue;
      const priority = obj.priority === 'urgent' || obj.priority === 'high' || obj.priority === 'medium' || obj.priority === 'low'
        ? obj.priority
        : undefined;
      actionItems.push({
        text,
        ...(typeof obj.owner === 'string' && obj.owner.trim() ? {owner: obj.owner.trim()} : {}),
        ...(priority ? {priority} : {}),
        ...(typeof obj.due === 'string' && obj.due.trim() ? {due: obj.due.trim()} : {}),
      });
    }
    if (actionItems.length >= 20) break;
  }

  const overview = typeof parsed.overview === 'string' ? parsed.overview.trim() : '';
  const decisions = strList(parsed.decisions, 16);
  const openQuestions = strList(parsed.openQuestions, 12);
  if (!overview && !decisions.length && !actionItems.length) return null;

  return {
    overview: overview || `Summary of ${detail.title}.`,
    decisions,
    actionItems,
    openQuestions,
    keyMoments: detail.bookmarks.map(m => ({
      ...(m.segmentId ? {segmentId: m.segmentId} : {}),
      elapsedMs: m.elapsedMs,
      mediaTimeSec: m.mediaTimeSec,
      label: m.excerpt ? `${m.label}: ${m.excerpt.slice(0, 120)}` : m.label,
    })),
    speakers: [...new Set(detail.segments.map(s => s.speaker).filter(Boolean))],
    generatedAt: new Date().toISOString(),
    model: modelLabel,
  };
}

/** Runs structured distillation using the account's configured Aux model (falling back cleanly to extractive). */
export async function distillRecordingSummary(
  daemon: Daemon,
  bindings: Bindings,
  detail: AudioBrainSessionDetail,
  signal?: AbortSignal,
): Promise<AudioBrainSummary> {
  try {
    const [{modelManagers}, {normalizeContext}, {completionAffinity}] = await Promise.all([
      import('../namespaces/models.ts'),
      import('@earendil-works/pi-ai'),
      import('../models/one-shot.ts'),
    ]);
    const models = await modelManagers(daemon, bindings);
    const manager = models(detail.accountId);
    const resolved = await (manager as {
      resolveForCategory?(category: string): Promise<{model: {provider: string; id: string; api?: string}; apiKey?: string} | null>;
      resolveDefault?(): Promise<{model: {provider: string; id: string; api?: string}; apiKey?: string} | null>;
      streamSimple(model: unknown, context: unknown, options?: unknown): Promise<{result(): Promise<{stopReason?: string; content?: unknown}>}>;
    }).resolveForCategory?.('fast').catch(() => null)
      ?? await (manager as {resolveDefault?(): Promise<{model: {provider: string; id: string; api?: string}; apiKey?: string} | null>}).resolveDefault?.().catch(() => null);

    if (resolved?.model) {
      const {systemPrompt, userPrompt} = buildDistillationPrompt(detail);
      const context = normalizeContext({
        systemPrompt,
        messages: [{role: 'user', content: userPrompt, timestamp: Date.now()}],
      } as never);
      const stream = await (manager as {
        streamSimple(model: unknown, context: unknown, options?: unknown): Promise<{result(): Promise<{stopReason?: string; content?: unknown}>}>;
      }).streamSimple(resolved.model, context, {
        maxTokens: 2048,
        ...(resolved.apiKey ? {apiKey: resolved.apiKey} : {}),
        ...(signal ? {signal} : {}),
        ...completionAffinity(resolved.model as never, 'audio-brain-distill'),
      });
      const reply = await stream.result();
      const textParts = Array.isArray(reply?.content)
        ? (reply.content as Array<{type?: string; text?: string}>).filter(p => p?.type === 'text' && typeof p.text === 'string').map(p => p.text!).join('\n')
        : typeof reply?.content === 'string' ? reply.content : '';
      const parsed = parseModelSummaryJson(textParts, detail, `${resolved.model.provider}/${resolved.model.id}`);
      if (parsed) return parsed;
    }
  } catch {
    // Graceful fallback when no model is configured or offline — never fail distillation.
  }
  return buildExtractiveSummary(detail);
}

function buildMeetingMemoryPage(detail: AudioBrainSessionDetail, summary: AudioBrainSummary): string {
  const day = localDay(detail.startedAt);
  const lines: string[] = [
    '---',
    `title: ${JSON.stringify(detail.title)}`,
    `type: ${detail.kind === 'meeting' ? 'meeting' : 'media-notes'}`,
    `updated_at: ${day}`,
    `source: audio-brain`,
    `recording_id: ${detail.id}`,
    ...(detail.calendarSeriesId ? [`series_id: ${JSON.stringify(detail.calendarSeriesId)}`] : []),
    ...(detail.attendees.length ? ['attendees:', ...detail.attendees.slice(0, 20).map(a => `  - ${JSON.stringify(a)}`)] : []),
    '---',
    '',
    `# ${detail.title}`,
    '',
    `- Date: ${day} · Duration: ${formatClockMs(detail.durationMs)}${detail.url ? ` · Source: ${detail.url}` : ''}`,
    '',
    '## Summary',
    '',
    summary.overview,
    '',
  ];

  if (summary.decisions.length) {
    lines.push('## Decisions', '');
    for (const d of summary.decisions) lines.push(`- ${d}`);
    lines.push('');
  }
  if (summary.actionItems.length) {
    lines.push('## Action Items', '');
    for (const item of summary.actionItems) {
      const meta = [item.owner ? `@${item.owner}` : '', item.due ? `due ${item.due}` : ''].filter(Boolean).join(' · ');
      lines.push(`- [ ] ${item.text}${meta ? ` (${meta})` : ''}`);
    }
    lines.push('');
  }
  if (summary.openQuestions.length) {
    lines.push('## Open Questions', '');
    for (const q of summary.openQuestions) lines.push(`- ${q}`);
    lines.push('');
  }
  if (detail.bookmarks.length) {
    lines.push('## Key Moments', '');
    for (const mark of detail.bookmarks) {
      const stamp = formatMediaSeconds(mark.mediaTimeSec, mark.elapsedMs);
      lines.push(`- [${stamp}] ${mark.label}${mark.excerpt ? ` — ${mark.excerpt}` : ''}`);
    }
    lines.push('');
  }
  if (detail.notesMarkdown.trim()) {
    lines.push('## Personal Notes', '', detail.notesMarkdown.trim(), '');
  }
  return `${lines.join('\n').trimEnd()}\n`;
}

function buildEpisodicAppendBlock(detail: AudioBrainSessionDetail, summary: AudioBrainSummary, meetingPagePath: string): string {
  const lines: string[] = [
    `### ${detail.title} (${formatClockMs(detail.durationMs)})`,
    `- ${summary.overview}`,
  ];
  for (const decision of summary.decisions.slice(0, 5)) {
    lines.push(`- Decision: ${decision}`);
  }
  for (const item of summary.actionItems.slice(0, 5)) {
    lines.push(`- Action: ${item.text}${item.owner ? ` (@${item.owner})` : ''}`);
  }
  lines.push(`- Notes: \`${meetingPagePath}\``);
  return lines.join('\n');
}

/** Saves a distilled Audio Brain summary into THAT Space's Memory with full Memory History diff + revert support. */
export async function saveDistilledSummaryToSpaceMemory(
  daemon: Daemon,
  bindings: Bindings,
  detail: AudioBrainSessionDetail,
  summary: AudioBrainSummary,
): Promise<{memoryPath: string; historyId: string; savedAt: number}> {
  const started = Date.now();
  const accountRoot = daemon.data.paths.accountTaskRoot(detail.accountId);
  const memoryRoot = ensureMemoryFolder(daemon, accountRoot);
  const files = memoryFiles.createMemoryFiles({
    controlHome: daemon.config.controlHome,
    taskHome: daemon.config.taskHome,
    boundary: daemon.boundary,
  });
  const lock = admittedPageLock(daemon.boundary, memoryFiles.lockFor);
  // A recording can finish after the originating window closes. Use the same durable
  // home and folder mapping as Memory Settings whenever the browser supplied it.
  const {homeSpaceId} = chatOwner(daemon, detail.accountId, {});
  const {prefix} = detail.spaceId && homeSpaceId
    ? await (await memoryCuration(daemon, bindings)).settingsScope(detail.accountId, {spaceId: detail.spaceId, homeSpaceId})
    : await resolveSpaceMemoryPrefix(daemon, detail.accountId, detail.spaceId, detail.spaceName);

  const day = localDay(detail.startedAt);
  const shortId = detail.id.replace(/[^a-zA-Z0-9]/g, '').slice(0, 6).toLowerCase();
  const meetingRel = `${prefix}meetings/${day}-${slugify(detail.title)}-${shortId}.md`;
  const episodicRel = `${prefix}episodic/${day}.md`;
  const meetingAbs = path.join(memoryRoot, meetingRel);
  const episodicAbs = path.join(memoryRoot, episodicRel);

  const before = new Map<string, string>();
  const after = new Map<string, string>();

  const meetingLease = await lock(meetingAbs).acquire();
  const episodicLease = await lock(episodicAbs).acquire();
  try {
    const prevMeeting = await readFile(meetingAbs, 'utf8').catch(() => null);
    const prevEpisodic = await readFile(episodicAbs, 'utf8').catch(() => null);
    if (prevMeeting !== null) before.set(meetingRel, prevMeeting);
    if (prevEpisodic !== null) before.set(episodicRel, prevEpisodic);

    const nextMeeting = buildMeetingMemoryPage(detail, summary);
    const marker = `<!-- audio-brain:${detail.id} -->`;
    const block = `${marker}\n${buildEpisodicAppendBlock(detail, summary, meetingRel)}\n<!-- /audio-brain:${detail.id} -->`;
    let nextEpisodic: string;
    if (prevEpisodic === null) {
      nextEpisodic = `# ${day}\n\n${block}\n`;
    } else if (prevEpisodic.includes(marker)) {
      const pattern = new RegExp(`<!-- audio-brain:${detail.id} -->[\\s\\S]*?<!-- /audio-brain:${detail.id} -->`);
      nextEpisodic = prevEpisodic.replace(pattern, block);
    } else {
      nextEpisodic = `${prevEpisodic.trimEnd()}\n\n${block}\n`;
    }

    await files.atomicWrite(meetingAbs, nextMeeting);
    await files.atomicWrite(episodicAbs, nextEpisodic);
    after.set(meetingRel, nextMeeting);
    after.set(episodicRel, nextEpisodic);
  } finally {
    episodicLease.release();
    meetingLease.release();
  }

  const changes = memoryFiles.diffMemorySnapshots(before, after);
  const entry = memoryFiles.createMemoryHistoryEntry({
    type: 'extraction',
    trigger: 'audio_brain',
    ...detail.spaceId && {spaceId: detail.spaceId},
    startedAt: new Date(started).toISOString(),
    finishedAt: new Date().toISOString(),
    elapsedMs: Date.now() - started,
    status: 'success',
    result: {
      summary: `Audio Brain distilled "${detail.title}"`,
      filesTouched: changes.map(c => c.path),
    },
    changes,
    messages: [],
  });
  await files.appendMemoryHistoryEntry(accountRoot, entry);
  bindings.notifyAgentFileChange(detail.accountId);
  void memoryManager(daemon).forAccount(detail.accountId).flushIfIndexed().catch(() => undefined);

  return {memoryPath: meetingRel, historyId: entry.id, savedAt: Date.now()};
}
