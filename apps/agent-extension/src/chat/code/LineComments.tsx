// Persistent multi-file inline diff & file line comments that accumulate across files and send together into the composer.
import {ChevronDown, ChevronRight, MessageSquare, Pencil, Send, Trash2} from 'lucide-react';
import {useEffect, useMemo, useRef, useState, useSyncExternalStore, type KeyboardEvent} from 'react';
import {chatStorageKey} from '../../platform/document-space.ts';
import {t} from '../../strings/t.ts';
import type {Chat} from '../session/store.ts';
import type {PullRequest} from './code.ts';
import {attachToChat, CodeIconButton, focusMainComposer, useCodeHost} from './parts.tsx';

export type LineCommentSide = 'additions' | 'deletions' | 'file';

export type LineComment = {
  id: string;
  path: string;
  side: LineCommentSide;
  startLine: number;
  endLine: number;
  snippet?: string;
  body: string;
  createdAt: number;
};

export type SendCommentsPayload = {
  text: string;
  comments: readonly LineComment[];
};

const commentsKey = (sessionId: string) => chatStorageKey('aux.code.lineComments.v1.' + sessionId);
const EMPTY: readonly LineComment[] = Object.freeze([]);
const store = new Map<string, readonly LineComment[]>();
const listeners = new Set<() => void>();

function storage(): Storage | undefined {
  try {
    return globalThis.sessionStorage;
  } catch {
    return undefined;
  }
}

function loadSession(sessionId: string): readonly LineComment[] {
  const key = commentsKey(sessionId);
  const cached = store.get(key);
  if (cached) return cached;
  let parsed: LineComment[] = [];
  try {
    const raw = storage()?.getItem(key);
    if (raw) {
      const value: unknown = JSON.parse(raw);
      if (Array.isArray(value)) {
        parsed = value.filter(
          (item): item is LineComment =>
            !!item &&
            typeof item === 'object' &&
            typeof (item as LineComment).id === 'string' &&
            typeof (item as LineComment).path === 'string' &&
            typeof (item as LineComment).body === 'string' &&
            Number.isSafeInteger((item as LineComment).startLine) &&
            Number.isSafeInteger((item as LineComment).endLine),
        );
      }
    }
  } catch {
    parsed = [];
  }
  const frozen = parsed.length ? Object.freeze(parsed) : EMPTY;
  store.set(key, frozen);
  return frozen;
}

function saveSession(sessionId: string, next: readonly LineComment[]): void {
  const key = commentsKey(sessionId);
  const frozen = next.length ? Object.freeze([...next]) : EMPTY;
  store.set(key, frozen);
  try {
    const bag = storage();
    if (bag) {
      if (frozen.length) bag.setItem(key, JSON.stringify(frozen));
      else bag.removeItem(key);
    }
  } catch {
    // Keep in-memory store even if sessionStorage is unavailable or full.
  }
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

export function listLineComments(sessionId: string): readonly LineComment[] {
  return loadSession(sessionId);
}

export function addLineComment(
  sessionId: string,
  input: Omit<LineComment, 'id' | 'createdAt'>,
): LineComment {
  const body = input.body.trim();
  const comment: LineComment = {
    ...input,
    body,
    id: crypto.randomUUID(),
    createdAt: Date.now(),
  };
  saveSession(sessionId, [...loadSession(sessionId), comment]);
  return comment;
}

export function updateLineComment(sessionId: string, id: string, body: string): void {
  const trimmed = body.trim();
  if (!trimmed) return removeLineComment(sessionId, id);
  const current = loadSession(sessionId);
  if (!current.some(item => item.id === id)) return;
  saveSession(sessionId, current.map(item => (item.id === id ? {...item, body: trimmed} : item)));
}

export function removeLineComment(sessionId: string, id: string): void {
  const current = loadSession(sessionId);
  const next = current.filter(item => item.id !== id);
  if (next.length !== current.length) saveSession(sessionId, next);
}

export function clearLineComments(sessionId: string): void {
  if (loadSession(sessionId).length) saveSession(sessionId, EMPTY);
}

/** Reactive subscription to all accumulated inline comments for `sessionId`. */
export function useLineComments(sessionId: string): readonly LineComment[] {
  return useSyncExternalStore(subscribe, () => loadSession(sessionId), () => EMPTY);
}

export function formatLineRange(startLine: number, endLine: number): string {
  return startLine === endLine ? `L${startLine}` : `L${startLine}–L${endLine}`;
}

/** Formats accumulated comments across files into structured Markdown for the chat composer. */
export function formatLineComments(comments: readonly LineComment[]): string {
  if (!comments.length) return '';
  const byFile = new Map<string, LineComment[]>();
  for (const comment of comments) {
    const group = byFile.get(comment.path);
    if (group) group.push(comment);
    else byFile.set(comment.path, [comment]);
  }
  const sections: string[] = [];
  for (const [path, items] of byFile) {
    const sorted = [...items].sort((a, b) => a.startLine - b.startLine || a.createdAt - b.createdAt);
    const lines = [`### \`${path}\``];
    for (const item of sorted) {
      const sideLabel = item.side === 'deletions' ? ' (before)' : item.side === 'additions' ? ' (after)' : '';
      lines.push(`- **${formatLineRange(item.startLine, item.endLine)}${sideLabel}:** ${item.body}`);
      if (item.snippet?.trim()) {
        const excerpt = item.snippet.replace(/\n$/, '').split('\n').slice(0, 8).join('\n');
        lines.push('  ```', ...excerpt.split('\n').map(line => `  ${line}`), '  ```');
      }
    }
    sections.push(lines.join('\n'));
  }
  return sections.join('\n\n');
}

/** Sends all accumulated comments into the composer (or an injected callback) and clears the queue. */
export async function sendLineCommentsToComposer(
  chat: Chat | undefined,
  comments: readonly LineComment[],
  onSendComments?: (payload: SendCommentsPayload) => void,
): Promise<boolean> {
  const text = formatLineComments(comments);
  if (!text) return false;
  if (onSendComments) {
    onSendComments({text, comments});
    return true;
  }
  if (!chat) return false;
  try {
    if (typeof chat.addDraft === 'function') {
      chat.addDraft(text);
    } else {
      await attachToChat(chat, [new File([text], 'line-comments.md', {type: 'text/markdown'})]);
    }
  } catch {
    await attachToChat(chat, [new File([text], 'line-comments.md', {type: 'text/markdown'})]);
  }
  focusMainComposer();
  return true;
}

/** Inline editor card anchored directly beneath selected lines in a diff or code file. */
export function InlineCommentEditor({
  path,
  startLine,
  endLine,
  side,
  initialBody = '',
  submitLabel,
  secondaryAction,
  value,
  onBodyChange,
  autoFocus = true,
  maxLength,
  onSave,
  onCancel,
}: {
  path: string;
  startLine: number;
  endLine: number;
  side: LineCommentSide;
  initialBody?: string;
  submitLabel?: string;
  secondaryAction?: {label: string; onAction(body: string): void};
  value?: string;
  onBodyChange?(body: string): void;
  autoFocus?: boolean;
  maxLength?: number;
  onSave(body: string): void;
  onCancel(): void;
}) {
  const [localBody, setBody] = useState(initialBody);
  const body = value ?? localBody;
  const inputRef = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    if (!autoFocus) return;
    const frame = requestAnimationFrame(() => inputRef.current?.focus({preventScroll: true}));
    return () => cancelAnimationFrame(frame);
  }, [autoFocus]);
  const submit = () => {
    const trimmed = body.trim();
    if (!trimmed) return;
    onSave(trimmed);
  };
  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      onCancel();
    } else if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
      event.preventDefault();
      submit();
    }
  };
  const sideText = side === 'deletions' ? t('Before') : side === 'additions' ? t('After') : undefined;
  return (
    <div className="code-line-comment code-line-comment--editor" role="region" aria-label={t('Draft line comment')}>
      <div className="code-line-comment__head">
        <MessageSquare size={13} strokeWidth={1.75} aria-hidden />
        <span className="code-line-comment__loc">
          <span className="aux-ltr">{path.split('/').pop()}</span>
          {' · '}
          <span className="code-tabular">{formatLineRange(startLine, endLine)}</span>
          {sideText ? ` · ${sideText}` : null}
        </span>
      </div>
      <textarea
        ref={inputRef}
        className="kit-input code-line-comment__input"
        rows={2}
        placeholder={t('Comment')}
        aria-label={t('Draft line comment')}
        value={body}
        maxLength={maxLength}
        onChange={event => {
          if (onBodyChange) onBodyChange(event.target.value);
          else setBody(event.target.value);
        }}
        onKeyDown={onKeyDown}
      />
      <div className="code-line-comment__actions">
        <span className="code-muted code-line-comment__hint">⌘↵</span>
        <button type="button" className="kit-button kit-button--ghost kit-button--xs" onClick={onCancel}>
          {t('Cancel')}
        </button>
        {secondaryAction && <button type="button" className="kit-button kit-button--outline kit-button--xs" disabled={!body.trim()}
          onClick={() => secondaryAction.onAction(body.trim())}>{secondaryAction.label}</button>}
        <button type="button" className="kit-button kit-button--default kit-button--xs" disabled={!body.trim()} onClick={submit}>
          {submitLabel ?? t('Comment')}
        </button>
      </div>
    </div>
  );
}

/** One saved inline comment rendered beneath its line in a diff or code file. */
export function InlineCommentCard({
  comment,
  onUpdate,
  onRemove,
}: {
  comment: LineComment;
  onUpdate?(id: string, body: string): void;
  onRemove?(id: string): void;
}) {
  const [editing, setEditing] = useState(false);
  if (editing && onUpdate) {
    return (
      <InlineCommentEditor
        path={comment.path}
        startLine={comment.startLine}
        endLine={comment.endLine}
        side={comment.side}
        initialBody={comment.body}
        submitLabel={t('Save')}
        onSave={next => {
          onUpdate(comment.id, next);
          setEditing(false);
        }}
        onCancel={() => setEditing(false)}
      />
    );
  }
  return (
    <div className="code-line-comment" data-comment-id={comment.id}>
      <div className="code-line-comment__head">
        <MessageSquare size={13} strokeWidth={1.75} aria-hidden />
        <span className="code-line-comment__loc code-tabular">{formatLineRange(comment.startLine, comment.endLine)}</span>
        <span className="code-card__space" />
        {onUpdate && <CodeIconButton label={t('Edit')} onClick={() => setEditing(true)}>
          <Pencil size={12} strokeWidth={1.75} aria-hidden />
        </CodeIconButton>}
        {onRemove && <CodeIconButton label={t('Remove line comment')} onClick={() => onRemove(comment.id)}>
          <Trash2 size={12} strokeWidth={1.75} aria-hidden />
        </CodeIconButton>}
      </div>
      <p className="code-line-comment__body">{comment.body}</p>
    </div>
  );
}

/** Sticky multi-file summary bar that sends all accumulated diff/file comments together into the composer. */
export function LineCommentsTray({
  onSelectFile,
  onSendComments,
  pr,
  onPublishToPr,
}: {
  pr?: PullRequest | null;
  onPublishToPr?(comments: readonly LineComment[]): Promise<boolean>;
  onSelectFile?(path: string, line?: number): void;
  onSendComments?(payload: SendCommentsPayload): void;
}) {
  const {sessionId, chat, toast} = useCodeHost();
  const comments = useLineComments(sessionId);
  const [expanded, setExpanded] = useState(false);
  const [sending, setSending] = useState(false);
  const fileCount = useMemo(() => new Set(comments.map(item => item.path)).size, [comments]);
  if (!comments.length) return null;

  const transfer = async (action: 'chat' | 'pr') => {
    if (sending) return;
    setSending(true);
    try {
      const ok = action === 'pr' ? await onPublishToPr?.(comments) : await sendLineCommentsToComposer(chat, comments, onSendComments);
      if (ok) {
        // Keep comments added or edited elsewhere while the request was in flight.
        saveSession(sessionId, loadSession(sessionId).filter(item => !comments.includes(item)));
        if (action === 'pr' && pr) toast('success', t('Comments saved to the review draft for PR #{1}.', pr.number));
      }
    } catch (error) {
      toast('error', error instanceof Error ? error.message : String(error));
    } finally {
      setSending(false);
    }
  };

  return (
    <section className="code-comments-tray" aria-label={t('Comments')}>
      <div className="code-comments-tray__bar">
        <button
          type="button"
          className="code-comments-tray__toggle"
          aria-expanded={expanded}
          onClick={() => setExpanded(value => !value)}
        >
          {expanded ? <ChevronDown size={14} strokeWidth={1.75} aria-hidden /> : <ChevronRight size={14} strokeWidth={1.75} aria-hidden />}
          <MessageSquare size={14} strokeWidth={1.75} aria-hidden />
          <span className="code-tabular">
            {comments.length} {comments.length === 1 ? t('Comment').toLowerCase() : t('Comments').toLowerCase()}
            {fileCount > 1 ? ` · ${fileCount} ${t('Files').toLowerCase()}` : ''}
          </span>
        </button>
        <span className="code-card__space" />
        <button type="button" className="kit-button kit-button--ghost kit-button--xs" disabled={sending} onClick={() => clearLineComments(sessionId)}>
          {t('Clear')}
        </button>
        {onPublishToPr && pr && (pr.state === 'open' || pr.state === 'draft') && (
          <button type="button" className="kit-button kit-button--outline kit-button--xs" disabled={sending} onClick={() => void transfer('pr')}>
            {t('Publish to PR #{1}', pr.number)}
          </button>
        )}
        <button type="button" className="kit-button kit-button--default kit-button--xs" disabled={sending} onClick={() => void transfer('chat')}>
          <Send size={12} strokeWidth={1.75} aria-hidden />
          {t('Add to message')}
        </button>
      </div>
      {expanded ? (
        <ul className="code-comments-tray__list">
          {comments.map(item => (
            <li key={item.id} className="code-comments-tray__item">
              <button
                type="button"
                className="code-comments-tray__jump"
                title={item.path}
                onClick={() => onSelectFile?.(item.path, item.startLine)}
              >
                <span className="code-comments-tray__file aux-ltr">{item.path.split('/').pop()}</span>
                <span className="code-muted code-tabular">{formatLineRange(item.startLine, item.endLine)}</span>
                <span className="code-comments-tray__preview">{item.body}</span>
              </button>
              <CodeIconButton label={t('Remove line comment')} onClick={() => removeLineComment(sessionId, item.id)}>
                <Trash2 size={12} strokeWidth={1.75} aria-hidden />
              </CodeIconButton>
            </li>
          ))}
        </ul>
      ) : null}
    </section>
  );
}
