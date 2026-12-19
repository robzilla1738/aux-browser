import path from 'node:path';
import {IMAGE_ROUTE} from './model-tools.ts';
import {storedAttachmentPath} from '../data/attachments.ts';
import {screenPairs} from '../../../shared/screen-selection.ts';
import {attachmentsOf} from './attachment-images.ts';
import type {ImageContent} from '@earendil-works/pi-ai';
import {retireSnapshots} from '../browse/retire.ts';
import {retireReads} from './retire-reads.ts';
import {keptFrom} from './image-budget.ts';
import * as text from './conversion-text.ts';
import {wrapAgentMessage} from './agent-message.ts';
import {questionLines} from '../prompts/conversion.ts';
import {sanitizeCrossModelMessages} from './handoff.ts';
import {trimOlderMedia, type MediaLimit} from './media-limit.ts';
import {stripSuppressedThinking} from './thinking-signature.ts';
import {filterExcludedRows} from './compaction.ts';

const childQuestion = (row: {kind?: unknown; metadata?: unknown}): string => {
  const {taskId, title, questions} = (row.metadata ?? {}) as {taskId?: unknown; title?: unknown; questions?: unknown};
  return row.kind === 'subagent_question' && typeof taskId === 'string' && Array.isArray(questions)
    ? `\n${wrapAgentMessage({from: taskId, title: typeof title === 'string' ? title : null, relation: 'subagent', text: questionLines(questions)})}` : '';
};

/** A swarm wake's board posts (swarm/host.ts): other agents' words, given as one agent message after Aux's own line. */
const boardPosts = (row: {kind?: unknown; metadata?: unknown}): string => {
  const {board, swarmId, title} = (row.metadata ?? {}) as {board?: unknown; swarmId?: unknown; title?: unknown};
  return row.kind === 'swarm_wake' && typeof board === 'string' && board
    ? `\n${wrapAgentMessage({from: `swarm:${typeof swarmId === 'string' ? swarmId : 'board'}`, title: typeof title === 'string' && title ? title : 'Swarm board', text: board})}` : '';
};

type Part = {type: string; text?: string; data?: string; mimeType?: string; id?: string; name?: string; arguments?: unknown};
const TOOL_IMAGE_BUDGET = 8 * 1024 * 1024;
export interface Row {
  role: string;
  content?: string | Part[] | undefined;
  timestamp?: number | undefined;
  stopReason?: string | undefined;
  toolCallId?: string | undefined;
  toolName?: string | undefined;
  isError?: boolean | undefined;
  details?: Record<string, unknown> | undefined;
  metadata?: Record<string, unknown> | undefined;
  [key: string]: unknown;
}
export interface ConvertOptions {
  model: {api: string; provider: string; id: string; input?: readonly string[]};
  /** Model ids trusted to tell tool output from instructions: their tool results are sent without markers. */
  trustedWithRawToolOutput?: ReadonlySet<string>;
  /** Which words the conversion puts round rows: today's (`supplied`, the default) or Aux's (`aux`). */
  textSet?: text.ConversionTextSet;
  attachmentImages?: ReadonlyMap<text.Attachment, ImageContent>;
  /** The chat's folder: a stored attachment (`./attachments/…`) is named by its full path there, so a model whose tools run
   * elsewhere (a local agent CLI in its own folder) reads it all the same. */
  attachmentFolder?: string | undefined;
  /** A skill the user chose, by its attachment: the full path of its SKILL.md. */
  skillFile?: ((attachment: text.Attachment) => string | undefined) | undefined;
  /** Durable SHA-256(kind\0signature) fingerprints of rejected thinking blocks to omit. */
  suppressedThinkingHashes?: ReadonlySet<string> | undefined;
  /** Route-learned media cap (count/bytes) to enforce by trimming oldest images first. */
  mediaLimit?: Pick<MediaLimit, 'maxImages' | 'maxBytes'> | undefined;
  /** User-excluded message keys (row ids or `ts:<timestamp>`) omitted from outgoing model context. */
  excludedKeys?: ReadonlySet<string> | undefined;
}

/** Models trusted to tell tool output from instructions, whose results go without markers.
 * Covers frontier families (Claude 4.5+, GPT-5+, Gemini 2.5+/3+, Muse Ember/Spark, DeepSeek, Qwen, Grok, Kimi)
 * so they don't pay a per-tool-call wrapper tax. */
export const TRUSTED_WITH_RAW_TOOL_OUTPUT: ReadonlySet<string> = new Set([
  'claude-fable-5', 'claude-fable-5-1', 'claude-haiku-4-5', 'claude-haiku-4.5', 'claude-haiku-5-5',
  'claude-opus-4-5', 'claude-opus-4.5', 'claude-opus-4-6', 'claude-opus-4-7', 'claude-opus-4-8',
  'claude-opus-4.6', 'claude-opus-4.7', 'claude-opus-4.8', 'claude-opus-5', 'claude-opus-5-5',
  'claude-sonnet-4-5', 'claude-sonnet-4.5', 'claude-sonnet-4-6', 'claude-sonnet-4.6', 'claude-sonnet-5',
  'gemini-2.5-pro', 'gemini-2.5-flash', 'gemini-3-pro', 'gemini-3-flash', 'gemini-3.0-pro', 'gemini-3.0-flash', 'gemini-3.1-pro-preview',
  'gpt-5', 'gpt-5.1', 'gpt-5.2', 'gpt-5.2-pro', 'gpt-5.3', 'gpt-5.3-codex', 'gpt-5.3-pro',
  'gpt-5.4', 'gpt-5.4-pro', 'gpt-5.5', 'gpt-5.5-pro', 'gpt-5.6', 'gpt-5.6-luna', 'gpt-5.6-luna-pro',
  'gpt-5.6-sol', 'gpt-5.6-sol-pro', 'gpt-5.6-terra', 'gpt-5.6-terra-pro', 'gpt-6-astra', 'gpt-6-luna', 'gpt-6-sol', 'gpt-6.1-sol',
  'muse-ember', 'muse-ember-1.1', 'muse-spark',
  'deepseek-chat', 'deepseek-reasoner', 'deepseek-r1', 'deepseek-v3',
  'qwen-3', 'qwen3-coder', 'qwen3-235b',
  'grok-3', 'grok-4',
  'kimi-k2.5', 'kimi-k2.7-code',
]);

/** Frontier family prefixes trusted with raw tool output (matched against `trustedModelKey(id)`). */
const TRUSTED_MODEL_PREFIX = /^(?:muse-ember|muse-spark|gemini-2-5|gemini-3|claude-(?:opus|sonnet|haiku|fable)-(?:4-[5-9]|[5-9])|gpt-(?:5(?:-[1-9]|$)|[6-9])|deepseek-(?:v3|v4|r1|r2|chat|reasoner)|qwen-?(?:2-5|3|4)|grok-(?:3|4|5)|kimi-k2)/;

/** The model id independent of a gateway's namespace, Bedrock/Vertex/OpenRouter decorators, a provider's date stamp and Claude/GPT version punctuation. */
export function trustedModelKey(id: string): string {
  const bare = id.slice(id.lastIndexOf('/') + 1).toLowerCase()
    .replace(/^(?:(?:us|eu|ap|global)\.)?(?:anthropic|openai|google|meta|mistral|cohere)\./, '')
    .replace(/:[^:]+$/, '')
    .replace(/@\d{8}$/, '')
    .replace(/-v\d+(?::\d+)?$/, '');
  return bare
    .replace(/(\d)\.(\d)/g, '$1-$2')
    .replace(/-20\d{2}(?:\d{4}|-\d{2}-\d{2})$/, '');
}
const trustedModelKeys = (ids: ReadonlySet<string>) => new Set([...ids].flatMap(id => [id, trustedModelKey(id)]));
const DEFAULT_TRUSTED_MODEL_KEYS = trustedModelKeys(TRUSTED_WITH_RAW_TOOL_OUTPUT);

/** Whether `modelId` is trusted with raw tool outputs without per-result boundary markers. */
export function isTrustedWithRawToolOutput(modelId: string, trustedSet: ReadonlySet<string> = TRUSTED_WITH_RAW_TOOL_OUTPUT): boolean {
  const key = trustedModelKey(modelId);
  if (trustedSet === TRUSTED_WITH_RAW_TOOL_OUTPUT) {
    return DEFAULT_TRUSTED_MODEL_KEYS.has(modelId) || DEFAULT_TRUSTED_MODEL_KEYS.has(key) || TRUSTED_MODEL_PREFIX.test(key);
  }
  const keys = trustedModelKeys(trustedSet);
  return keys.has(modelId) || keys.has(key);
}

const toolCalls = (row: Row) => Array.isArray(row.content) ? row.content.filter(part => part.type === 'toolCall') : [];
const isFailedReply = (row: Row) => row.role === 'assistant' && (row.stopReason === 'aborted' || row.stopReason === 'error');

/** Pass 1: every tool call answered once, directly after its reply, in the order of the calls.
 * Also repairs interleaved parallel early-recorded CLI tool calls (e.g. `A(c1), A(c2), R(c1), R(c2)` or
 * `A(c1), R(c2), A(c2), R(c1)`) by merging consecutive turn-local tool-call assistant rows when later/earlier
 * results cross assistant boundaries, without fabricating fake errors or dropping real results. */
export function repairToolCalls(rows: readonly Row[], textSet?: text.ConversionTextSet): Row[] {
  const words = text.conversionTextFor(textSet);
  const out: Row[] = [];
  let changed = false;
  const parseCalls = (row: Row) => toolCalls(row).map(call => typeof call.arguments === 'string'
    ? (changed = true, {...call, arguments: safeParse(call.arguments)})
    : call);
  const withParsedContent = (row: Row, calls: Part[]): Part[] => {
    const parts = Array.isArray(row.content) ? row.content : [];
    const byId = new Map(calls.map(c => [c.id, c]));
    return parts.map(part => part.type === 'toolCall' ? (byId.get(part.id) ?? part) : part);
  };
  const isTurnBoundary = (row: Row) =>
    row.role === 'user' || row.role === 'user-message-metadata' || row.role === 'system'
    || row.role === 'compaction' || row.role === 'branch-summary' || row.role === 'system-message';

  for (let index = 0; index < rows.length; index++) {
    const row = rows[index]!;
    if (isFailedReply(row)) {
      // A reply that cannot be replayed goes, with the results that follow it; other rows up to the next reply stay.
      changed = true;
      for (index++; index < rows.length && rows[index]!.role !== 'assistant'; index++) if (rows[index]!.role !== 'toolResult') out.push(rows[index]!);
      index--;
      continue;
    }
    if (row.role === 'toolResult') {
      // A result with no reply before it that asked for it.
      changed = true;
      continue;
    }
    if (row.role !== 'assistant' || !toolCalls(row).length) {
      out.push(row);
      continue;
    }

    // Standard single-assistant scan up to the next assistant row.
    const rawCalls = toolCalls(row);
    const localCallIds = new Set(rawCalls.map(c => c.id).filter((id): id is string => typeof id === 'string'));
    const localResults = new Map<string, Row>();
    const localOrphans: Row[] = [];
    let next = index + 1;
    for (; next < rows.length && rows[next]!.role !== 'assistant'; next++) {
      const candidate = rows[next]!;
      if (candidate.role === 'toolResult') {
        if (candidate.toolCallId && localCallIds.has(candidate.toolCallId) && !localResults.has(candidate.toolCallId)) {
          localResults.set(candidate.toolCallId, candidate);
        } else {
          localOrphans.push(candidate);
        }
      }
    }

    // Check if interleaved parallel early-recorded assistant rows follow within the same turn:
    // only merge when at least one call/result pairs across the assistant boundary!
    const hasMissingLocal = rawCalls.some(c => !c.id || !localResults.has(c.id));
    const canPeekNext = next < rows.length && rows[next]!.role === 'assistant' && !isFailedReply(rows[next]!) && toolCalls(rows[next]!).length > 0;
    const hitTurnBoundaryBeforeNext = rows.slice(index + 1, next).some(isTurnBoundary);
    if ((hasMissingLocal || localOrphans.length > 0) && canPeekNext && !hitTurnBoundaryBeforeNext) {
      const groupAssistants: Row[] = [row];
      const groupCalls: Part[] = [...rawCalls];
      const callOwner = new Map<string, number>();
      for (const c of rawCalls) if (c.id) callOwner.set(c.id, 0);
      const groupResults = new Map<string, {row: Row; seenAfterAssistant: number}>();
      const groupOthers: Row[] = [];
      let end = index + 1;
      let assistantIdx = 0;

      for (; end < rows.length; end++) {
        const candidate = rows[end]!;
        if (isTurnBoundary(candidate)) break;
        if (candidate.role === 'assistant') {
          if (isFailedReply(candidate) || !toolCalls(candidate).length) break;
          // Stop merging once every earlier assistant's calls are already answered and no orphan matched this row.
          const allPrevAnswered = [...callOwner.keys()].every(id => groupResults.has(id));
          const candidateCallIds = new Set(toolCalls(candidate).map(c => c.id).filter((id): id is string => typeof id === 'string'));
          const earlyResultMatchesCandidate = [...groupResults.keys()].some(id => candidateCallIds.has(id));
          if (allPrevAnswered && !earlyResultMatchesCandidate) break;
          assistantIdx = groupAssistants.length;
          groupAssistants.push(candidate);
          for (const c of toolCalls(candidate)) {
            groupCalls.push(c);
            if (c.id && !callOwner.has(c.id)) callOwner.set(c.id, assistantIdx);
          }
          continue;
        }
        if (candidate.role === 'toolResult') {
          if (candidate.toolCallId && !groupResults.has(candidate.toolCallId)) {
            groupResults.set(candidate.toolCallId, {row: candidate, seenAfterAssistant: assistantIdx});
          }
          continue;
        }
        groupOthers.push(candidate);
      }

      // Verify that merging actually resolves at least one cross-boundary (call -> result) pair.
      let resolvedCrossBoundary = false;
      if (groupAssistants.length > 1) {
        for (const [id, owner] of callOwner) {
          const found = groupResults.get(id);
          if (found && found.seenAfterAssistant !== owner) {
            resolvedCrossBoundary = true;
            break;
          }
        }
      }

      if (resolvedCrossBoundary) {
        changed = true;
        const mergedParts: Part[] = [];
        const allParsedCalls: Part[] = [];
        for (const asst of groupAssistants) {
          const parsed = parseCalls(asst);
          allParsedCalls.push(...parsed);
          mergedParts.push(...withParsedContent(asst, parsed));
        }
        out.push({...groupAssistants[0]!, content: mergedParts});
        for (const call of allParsedCalls) {
          const found = call.id ? groupResults.get(call.id)?.row : undefined;
          out.push(found ?? {role: 'toolResult', toolCallId: call.id, toolName: call.name, content: [{type: 'text', text: words.didNotComplete(String(call.name), String(call.id))}], isError: true, timestamp: row.timestamp});
        }
        out.push(...groupOthers);
        index = end - 1;
        continue;
      }
    }

    const calls = parseCalls(row);
    out.push(calls.some((call, at) => call !== rawCalls[at]) ? {...row, content: withParsedContent(row, calls)} : row);
    const results = new Map<string, Row>(), others: Row[] = [];
    for (let cursor = index + 1; cursor < next; cursor++) {
      const candidate = rows[cursor]!;
      if (candidate.role !== 'toolResult') others.push(candidate);
      else if (!calls.some(call => call.id === candidate.toolCallId) || results.has(candidate.toolCallId!)) changed = true;
      else results.set(candidate.toolCallId!, candidate);
    }
    for (const call of calls) {
      const found = results.get(call.id!);
      if (!found) changed = true;
      out.push(found ?? {role: 'toolResult', toolCallId: call.id, toolName: call.name, content: [{type: 'text', text: words.didNotComplete(String(call.name), String(call.id))}], isError: true, timestamp: row.timestamp});
    }
    if (others.length && [...rows.slice(index + 1, next)].findIndex(candidate => candidate.role !== 'toolResult') < results.size) changed = true;
    out.push(...others);
    index = next - 1;
  }
  return changed ? out : [...rows];
}

function safeParse(value: string): unknown {
  try {
    return JSON.parse(value);
  } catch {
    return {};
  }
}

/** The line before an attached picture: a file by its name, a selected area as what it is. */
const imageLabel = (attachment: text.Attachment) => attachment.type === 'selection' ? 'The area the user selected on the page, as a picture:'
  : `Attached image: ${JSON.stringify(attachment.path ?? attachment.name ?? 'Image')}`;

const contentText = (content: Row['content']) => typeof content === 'string' ? content : (content ?? []).filter(part => part.type === 'text').map(part => part.text ?? '').join('\n');

function wellFormed<T>(value: T): T {
  if (typeof value === 'string') return (value.isWellFormed() ? value : value.toWellFormed()) as T;
  if (Array.isArray(value)) {
    let copy: unknown[] | undefined;
    for (let i = 0; i < value.length; i++) {
      const item = value[i], fixed = wellFormed(item);
      if (fixed !== item) {
        if (!copy) copy = value.slice(0, i);
        copy.push(fixed);
      } else if (copy) {
        copy.push(item);
      }
    }
    return (copy ?? value) as T;
  }
  if (value && typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    const keys = Object.keys(obj);
    let copy: Record<string, unknown> | undefined;
    for (let i = 0; i < keys.length; i++) {
      const key = keys[i]!;
      const item = obj[key];
      const fixed = key === 'data' ? item : wellFormed(item);
      if (fixed !== item) {
        if (!copy) {
          copy = {};
          for (let j = 0; j < i; j++) {
            const prev = keys[j]!;
            copy[prev] = obj[prev];
          }
        }
        copy[key] = fixed;
      } else if (copy) {
        copy[key] = item;
      }
    }
    return (copy ?? value) as T;
  }
  return value;
}

/** Pass 2: the repaired rows as provider messages. */
export function convertToLlm(rows: readonly Row[], {model, trustedWithRawToolOutput = TRUSTED_WITH_RAW_TOOL_OUTPUT, textSet, attachmentImages, attachmentFolder, skillFile, suppressedThinkingHashes, mediaLimit, excludedKeys}: ConvertOptions): Row[] {
  const conversion = text.conversionTextFor(textSet);
  // The note names what the model reads where it reads it: a stored file by its full path, a chosen skill by its SKILL.md.
  const located = (attachments: readonly text.Attachment[]) => attachments.map(attachment => {
    const stored = attachmentFolder ? storedAttachmentPath(attachment.path) : null, skill = attachment.type === 'skill' ? skillFile?.(attachment) : undefined;
    return stored ? {...attachment, path: path.join(attachmentFolder!, stored)} : skill ? {...attachment, skillFile: skill} : attachment;
  });
  const words = {...conversion, attachmentNote: (attachments: readonly text.Attachment[], first: boolean) => conversion.attachmentNote(located(attachments), first)};
  /** The images a stopped request carried: its attached ones, read for this request, and those in its own content. */
  const carriedImages = (attachments: readonly text.Attachment[], content: Row['content']): Part[] => [
    ...attachments.flatMap(attachment => {
      const image = attachmentImages?.get(attachment);
      return image ? [{type: 'text', text: imageLabel(attachment)}, image as unknown as Part] : [];
    }),
    ...Array.isArray(content) ? content.filter(part => part.type === 'image') : [],
  ];
  const filteredRows = filterExcludedRows(rows, excludedKeys);
  const repaired = repairToolCalls(filteredRows, textSet), out: Row[] = [];
  const trusted = isTrustedWithRawToolOutput(model.id, trustedWithRawToolOutput);
  const firstUser = repaired.findIndex(row => row.role === 'user' || row.role === 'user-message-metadata');
  const systemRow = repaired[0]?.role === 'system' ? repaired[0] : undefined;
  const hasSystemRow = systemRow !== undefined;
  let warningEmitted = typeof systemRow?.content === 'string' && systemRow.content.includes(words.TOOL_OUTPUT_WARNING);
  // Rows an interrupt steer replaces: the interrupted request and its attachment row.
  const replaced = new Set<number>(), replacement = new Map<number, Row['content']>();
  repaired.forEach((row, index) => {
    if (row.role !== 'user' || !row.metadata?.interruptSteer) return;
    const earlier = repaired.slice(0, index).findLastIndex(candidate => candidate.role === 'user');
    if (earlier < 0) return;
    replaced.add(earlier);
    const before = repaired[earlier - 1];
    if (before?.role === 'user-message-metadata') replaced.add(earlier - 1);
    const attached = attachmentsOf(before?.role === 'user-message-metadata' ? before : repaired[earlier]);
    const note = attached.length || before?.role === 'user-message-metadata' ? words.attachmentNote(attached, earlier - 1 === firstUser) : '';
    const replaced_ = words.interrupted({earlier: contentText(repaired[earlier]!.content), note, latest: row.content ?? ''});
    // The stopped request's images go with it: the model still sees what the user showed.
    const images = carriedImages(attached, repaired[earlier]!.content);
    replacement.set(index, images.length ? [...typeof replaced_ === 'string' ? [{type: 'text', text: replaced_}] : replaced_, ...images] : replaced_);
  });
  repaired.forEach((row, index) => {
    if (replaced.has(index)) return;
    switch (row.role) {
      case 'system': if (index === 0) out.push(row); return;
      case 'user': {
        const before = repaired[index - 1];
        const legacy = before?.role === 'user-message-metadata';
        const attached = attachmentsOf(legacy ? before : row);
        const parts: Part[] = [];
        const pending: text.Attachment[] = [];
        const screens = screenPairs(attached);
        for (const attachment of attached) {
          const image = attachmentImages?.get(attachment);
          if (image && screens.get(attachment)?.path) {
            // Keep the identity for pairing with extracted text. The pixels travel inline.
            const {path: _path, ...inline} = attachment;
            pending.push(inline);
            parts.push(image);
            continue;
          }
          if (image) parts.push({type: 'text', text: imageLabel(attachment)}, image);
          // A selected area's picture goes beside its words, its page and its elements, which the note still gives.
          if (!image || attachment.type === 'selection') pending.push(attachment);
        }
        const note = pending.length && (!legacy || parts.length) ? words.attachmentNote(pending, index === firstUser || index - 1 === firstUser) : '';
        const prompt = replacement.get(index) ?? row.content;
        const content = note || parts.length
          ? [...note ? [{type: 'text', text: note}] : [], ...typeof prompt === 'string' ? [{type: 'text', text: prompt}] : prompt ?? [], ...parts]
          : prompt;
        out.push({role: 'user', content, timestamp: row.timestamp});
        return;
      }
      case 'user-message-metadata': {
        const attached = attachmentsOf(row);
        if (repaired[index + 1]?.role === 'user' && attached.some(attachment => attachmentImages?.has(attachment))) return;
        const note = words.attachmentNote(attached, index === firstUser);
        if (note) out.push({role: 'user', content: note, timestamp: row.timestamp});
        return;
      }
      // Today's conversion gives every tool call an empty `input` beside its arguments (chat-loading.json).
      // Omit empty `content: []` assistant rows (e.g. mid-thinking preemption) so providers never reject them with 400.
      case 'assistant': {
        if (row.stopReason === 'aborted') return;
        if (Array.isArray(row.content)) {
          if (row.content.length === 0) return;
          out.push({...row, content: (row.content as Part[]).map(part => part.type === 'toolCall' && !('input' in part) ? {...part, input: {}} : part)});
          return;
        }
        if (typeof row.content === 'string' && row.content.length === 0) return;
        out.push(row);
        return;
      }
      case 'system-message': out.push({role: 'user', content: row.kind === 'agent_message' || row.kind === 'fork_notice' ? contentText(row.content) : words.systemMessage(contentText(row.content)) + childQuestion(row) + boardPosts(row), timestamp: row.timestamp}); return;
      case 'verify-evidence': {
        const checks = Array.isArray(row.checks) ? row.checks as {command?: string; passed?: boolean; exitCode?: number | null; timedOut?: boolean; durationMs?: number; summary?: string}[] : [];
        const passed = row.passed === true;
        const passCount = checks.filter(c => c.passed).length;
        const lines = [
          `Verify-on-Stop result: ${passed ? 'PASSED' : 'FAILED'} (${passCount}/${checks.length} checks passed).`,
          ...checks.map(check => {
            const status = check.passed ? 'PASS' : 'FAIL';
            const code = check.timedOut ? 'timeout' : (check.exitCode ?? '?');
            const dur = typeof check.durationMs === 'number' ? `, ${check.durationMs}ms` : '';
            return `- [${status}] \`${check.command ?? 'check'}\` (exit ${code}${dur}): ${check.summary ?? ''}`;
          }),
        ];
        out.push({role: 'user', content: words.systemMessage(lines.join('\n')), timestamp: row.timestamp});
        return;
      }
      case 'compaction': out.push({role: 'user', content: words.compaction(String(row.summary ?? '')), timestamp: row.timestamp}); return;
      case 'branch-summary': out.push({role: 'user', content: words.branchSummary(String(row.summary ?? '')), timestamp: row.timestamp}); return;
      case 'toolResult': {
        let content = (Array.isArray(row.content) ? row.content : [{type: 'text', text: String(row.content ?? '')}]).map(part => ({...part}));
        // (1) An error that says nothing.
        if (row.isError && !content.some(part => part.type === 'text' && part.text?.trim())) content = [{type: 'text', text: words.FAILED_WITHOUT_MESSAGE}];
        // (2) The browser tool's compact form.
        if (row.toolName === 'repl' && Array.isArray(row.details?.contextContent)) content = (row.details.contextContent as Part[]).map(part => ({...part}));
        // (3) Media in an error, or media the provider contract cannot carry. The answer cannot depend on
        // the row's position: an appended turn must extend the same bytes a prompt cache already holds.
        content = content.map(part => part.type !== 'text' && (row.isError || part.type !== 'image')
          ? {type: 'text', text: words.mediaPlaceholder({type: part.type, ...part.mimeType ? {mimeType: part.mimeType} : {}}, row.isError ? 'failed' : 'unsupported')} : part);
        // (4) Markers around the output for a model not trusted with it raw. The framing warning is stated once in
        // the system prompt (by renderPrompt) or at most once on the first tool result — never repeated on every call.
        if (!trusted) {
          let tampered = false;
          content = content.map(part => {
            if (part.type !== 'text' || !part.text) return part;
            const cleaned = words.neutralise(part.text);
            tampered ||= cleaned.tampered;
            return {...part, text: cleaned.text};
          });
          const tool = row.toolName ?? 'tool', id = row.toolCallId ?? '', notice = tampered ? [{type: 'text', text: words.TOOL_OUTPUT_TAMPERED}] : [];
          // When a system prompt is present (all real requests), state the warning at most once (0 times in tool results
          // when renderPrompt already placed it in the system prompt). Standalone transcript conversion without a system
          // row keeps the per-row conformance shape for untrusted models.
          const warningPart = hasSystemRow
            ? (warningEmitted ? [] : (warningEmitted = true, [{type: 'text', text: words.TOOL_OUTPUT_WARNING}]))
            : [{type: 'text', text: words.TOOL_OUTPUT_WARNING}];
          content = [{type: 'text', text: words.toolOutputBegin(tool, id)}, ...warningPart, ...words.tamperNoticeAt === 'before' ? notice : [], ...content,
            ...words.tamperNoticeAt === 'after' ? notice : [], {type: 'text', text: words.toolOutputEnd(tool, id)}];
        }
        out.push({...row, content});
        return;
      }
      default: return;
    }
  });
  // Cross-model handoff: strip opaque foreign thinking/signatures and normalize cross-provider toolCall IDs
  // while leaving same-model history byte-identical for prompt caching.
  const sanitized = sanitizeCrossModelMessages(out, model);
  if (sanitized !== out) out.splice(0, out.length, ...sanitized);
  // Durable per-session suppression of previously rejected thinking-block signatures.
  if (suppressedThinkingHashes && suppressedThinkingHashes.size > 0) {
    const healed = stripSuppressedThinking(out, suppressedThinkingHashes);
    if (healed.stripped > 0) out.splice(0, out.length, ...healed.rows);
  }
  // Drop any assistant row left empty (`content: []`) after cross-model sanitization or suppressed-thinking stripping.
  if (out.some(row => row.role === 'assistant' && Array.isArray(row.content) && row.content.length === 0)) {
    const nonEmpty = out.filter(row => !(row.role === 'assistant' && Array.isArray(row.content) && row.content.length === 0));
    out.splice(0, out.length, ...nonEmpty);
  }
  // A model switch can leave images from the prior model in the transcript.
  if (model.input && !model.input.includes('image')) {
    for (const [index, row] of out.entries()) {
      if (Array.isArray(row.content) && row.content.some(part => part.type === 'image')) {
        out[index] = {...row, content: row.content.map(part => part.type === 'image' ? {type: 'text', text: IMAGE_ROUTE} : part)};
      }
    }
  }
  const images = out.flatMap((row, index) => row.role === 'toolResult' && Array.isArray(row.content)
    ? row.content.flatMap(part => part.type === 'image' && part.data ? [{index, data: part.data}] : []) : []);
  const cut = images.slice(0, keptFrom(images.map(image => image.data.length), TOOL_IMAGE_BUDGET));
  const kept = retireSnapshots(retireReads(out));
  for (const index of new Set(cut.map(image => image.index))) {
    const row = kept[index]!, gone = new Set(cut.filter(image => image.index === index).map(image => image.data));
    if (!Array.isArray(row.content)) continue;
    kept[index] = {...row, content: row.content.map(part => part.type === 'image' && part.data && gone.has(part.data)
      ? {type: 'text', text: words.mediaPlaceholder({type: 'image', ...part.mimeType ? {mimeType: part.mimeType} : {}}, 'stale')} : part)};
  }
  const mediaTrimmed = mediaLimit ? trimOlderMedia(kept, mediaLimit) : {rows: kept, trimmed: 0};
  return wellFormed(mediaTrimmed.rows);
}


/** The key that tells two stored rows apart, so a row found again is not written twice. */
export function messageKey(row: Row, index: number): string {
  switch (row.role) {
    case 'turn-lifecycle': return `turn:${row.turnId}:${row.event}`;
    case 'toolResult': return `toolResult:${row.toolCallId}`;
    case 'steering': return `steering:${row.id}`;
    default: return `${row.role}:${row.timestamp ?? index}`;
  }
}
