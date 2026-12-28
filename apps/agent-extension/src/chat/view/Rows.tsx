import './attachment-stack.css';
import {ArrowRight, Bot, Check, GitFork, Pencil, RefreshCw, Split, Target, Undo2, X} from 'lucide-react';
import {lazy, memo, Suspense, useContext, useEffect, useState, useSyncExternalStore} from 'react';
import {McpAppChat} from '../mcp/mcp-context.ts';
import {canSendEdit, editDrafts} from '../composer/draft.ts';
import {modelOf} from '../composer/models.ts';
import type {Row} from '../rows.ts';
import {AttachmentStack} from './AttachmentChip.tsx';
import {SourceExcerptActions} from './SourceExcerpt.tsx';
import {chipAttachments, messageParts} from '../composer/pills.ts';
import {Pill} from './Pill.tsx';
import {ErrorActionsContext, RowActionsContext} from './row-actions.ts';
import {ErrorBox, FindContext, RunRow} from './Run.tsx';
import {isWrappedAgentMessage, parseRawAgentMessage, parseSystemAgentMessage, type ParsedAgentMessage} from './agent-message.ts';
import {normalFind} from './find.ts';
import {ProviderLogo} from '../../kit/ProviderLogo.tsx';
import {ErrorBoundary} from '../../settings/kit/Kit.tsx';
import {shortDate, toolName} from '../../continue/native-sessions.ts';
import {ToolMark} from '../../continue/ToolMark.tsx';
import {t} from '../../strings/t.ts';
import {CopyButton} from './CopyButton.tsx';
import {MessageControlButtons, MessageControlNote, useMessageControl} from './MessageControl.tsx';
import {causeText} from '../composer/goal.ts';
import type {GoalCheckMessage, VerifyEvidenceMessage} from '../messages.ts';

const MOST_LINES = 20;
const AGENT_COLLAPSE_LINES = 6;
const AGENT_COLLAPSE_CHARS = 500;

/** Whole seconds until a time, counted down while there is one; 0 once it has come. */
function useSecondsLeft(at: number | undefined): number {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    setNow(Date.now());
    if (at === undefined || at <= Date.now()) return;
    const tick = setInterval(() => {
      const time = Date.now();
      setNow(time);
      if (time >= at) clearInterval(tick);
    }, 1_000);
    return () => clearInterval(tick);
  }, [at]);
  return at === undefined ? 0 : Math.max(0, Math.ceil((at - now) / 1_000));
}

/** The attempt, out of the most when that is known, and the countdown to the next one when its time is (9.4). */
function Retrying({row}: {row: Row & {type: 'retrying'}}) {
  const seconds = useSecondsLeft(row.retryAt);
  const label = row.maxAttempts
    ? seconds ? t('Retrying {1}/{2} in {3}s', row.attempt, row.maxAttempts, seconds) : t('Retrying {1}/{2}', row.attempt, row.maxAttempts)
    : seconds ? t('Retrying in {1}s (attempt {2})', seconds, row.attempt) : t('Retrying (attempt {1})', row.attempt);
  return (
    <div className="chat-notice" role="status">
      <RefreshCw size={16} strokeWidth={1.75} aria-hidden />
      {label}
      <span className="chat-notice__detail">{row.errorMessage}</span>
    </div>
  );
}

/** What a row may do in this host. Absent on a read-only transcript, where rows have no actions. */
export {RowActionsContext, type RowActions} from './row-actions.ts';

const drafts = editDrafts();

function MessageEditor({chatId, row, onDone}: {chatId: string; row: Row & {type: 'user-message'}; onDone(): void}) {
  const actions = useContext(RowActionsContext);
  const [text, setText] = useState(() => drafts.get(chatId, row.key) ?? row.text);
  const [isPending, setPending] = useState(false);
  const [failure, setFailure] = useState('');
  const canSend = canSendEdit(text, row.attachments) && !isPending;
  const close = () => (drafts.discard(chatId, row.key), onDone());
  const send = async () => {
    if (!canSend || !actions) return;
    setPending(true);
    try {
      await actions.editMessage(row.key, text.trim());
      close();
    } catch (error) {
      // The editor stays open with its text.
      setFailure(error instanceof Error ? error.message : t('Failed to edit the message.'));
      setPending(false);
    }
  };
  return (
    <div className="chat-edit">
      <textarea
        className="chat-edit__field"
        autoFocus
        placeholder={t('Edit message')}
        aria-label={t('Edit message')}
        value={text}
        onChange={event => (drafts.set(chatId, row.key, event.target.value), setText(event.target.value))}
        onKeyDown={event => {
          if (event.key === 'Escape') return close();
          if (event.key !== 'Enter' || event.shiftKey || event.altKey || event.nativeEvent.isComposing) return;
          event.preventDefault();
          void send();
        }}
      />
      {failure ? (
        <p className="chat-edit__failure" role="alert">
          {failure}
        </p>
      ) : null}
      <div className="chat-edit__buttons">
        <button type="button" className="kit-button kit-button--ghost kit-button--sm" onClick={close}>
          {t('Cancel')}
        </button>
        <button type="button" className="kit-button kit-button--default kit-button--sm" aria-busy={isPending} disabled={!canSend} onClick={() => void send()}>
          {t('Send')}
        </button>
      </div>
    </div>
  );
}

const RewindPreviewDialog = lazy(() => import('./RewindPreviewDialog.tsx').then(module => ({default: module.RewindPreviewDialog})));

function UserMessage({chatId, row}: {chatId: string; row: Row & {type: 'user-message'}}) {
  const [showsAll, setShowsAll] = useState(false);
  const chat = useContext(McpAppChat);
  const [isRewinding, setRewinding] = useState(false);
  const [isEditing, setEditing] = useState(() => drafts.get(chatId, row.key) !== undefined);
  const actions = useContext(RowActionsContext);
  const found = useMessageControl({role: 'user', timestamp: row.timestamp});
  const control = row.steering === undefined ? found : undefined;
  if (row.steering === undefined && row.attachments.length === 0 && isWrappedAgentMessage(row.text)) {
    const parsed = parseRawAgentMessage(row.text);
    if (parsed) return <AgentMessageNotice parsed={parsed} />;
  }
  const lines = row.text.split('\n');
  const isLong = lines.length > MOST_LINES;
  const chips = chipAttachments(row.text, row.attachments);
  const parts = messageParts(isLong && !showsAll ? lines.slice(0, MOST_LINES).join('\n') : row.text, row.attachments);
  if (isEditing) return <MessageEditor chatId={chatId} row={row} onDone={() => setEditing(false)} />;
  return (
    <div className="chat-user" data-role="user" data-steering-state={row.steering} data-message-control={control?.status}>
      {chips.length ? (
        <div className="chat-user__attachments">
          <AttachmentStack attachments={chips} />
          <SourceExcerptActions attachments={chips} />
        </div>
      ) : null}
      {parts.length ? (
        <p className="chat-user__bubble">
          {parts.map((part, index) => (typeof part === 'string' ? part : <Pill key={index} item={row.attachments.find(attachment => attachment.id === part.id)!} opens />))}
        </p>
      ) : null}
      {isLong ? (
        <button type="button" className="chat-button chat-button--ghost" onClick={() => setShowsAll(!showsAll)}>
          {showsAll ? t('Show less') : t('Show more')}
        </button>
      ) : null}
      <MessageControlNote control={control} />
      {(actions || control) && row.steering === undefined ? (
        <div className="chat-actions">
          {row.text && <CopyButton value={row.text} />}
          {actions ? (
            <>
              <button type="button" className="kit-button kit-button--ghost kit-button--icon-xs" aria-label={t('Edit')} title={t('Edit')} onClick={() => setEditing(true)}>
                <Pencil size={14} strokeWidth={1.75} aria-hidden />
              </button>
              <button type="button" className="kit-button kit-button--ghost kit-button--icon-xs" aria-label={t('Rewind')} title={t('Rewind')} onClick={() => (chat ? setRewinding(true) : void actions.rewind(row.key))}>
                <Undo2 size={14} strokeWidth={1.75} aria-hidden />
              </button>
              {actions.fork ? <ForkButton messageKey={row.key} /> : null}
            </>
          ) : null}
          {control ? <MessageControlButtons control={control} /> : null}
        </div>
      ) : null}
      {isRewinding && chat ? (
        <Suspense fallback={null}>
          <RewindPreviewDialog chat={chat} messageKey={row.key} onClose={() => setRewinding(false)} />
        </Suspense>
      ) : null}
    </div>
  );
}

/** Fork from here: the chat before this message, in a new chat with the message in its composer. It
 * spins while the fork is on its way; a failure is said over the composer. */
function ForkButton({messageKey}: {messageKey: string}) {
  const actions = useContext(RowActionsContext)!;
  const busy = actions.busy;
  const isForking = useSyncExternalStore(busy?.subscribe ?? noSubscription, () => busy?.get()?.kind === 'fork' && busy.get()?.messageKey === messageKey);
  const isBusy = useSyncExternalStore(busy?.subscribe ?? noSubscription, () => busy?.get() !== undefined);
  return (
    <button type="button" className="kit-button kit-button--ghost kit-button--icon-xs" aria-label={isForking ? t('Forking…') : t('Fork from here')} title={t('Fork from here')}
      aria-busy={isForking} disabled={isBusy} onClick={() => actions.fork!(messageKey)}>
      {isForking ? <span className="kit-spinner" aria-hidden /> : <GitFork size={14} strokeWidth={1.75} aria-hidden />}
    </button>
  );
}
const noSubscription = () => () => {};

/** "Branched from" and the parent chat, a link where the host can open chats (9.3). */
function BranchMarker({parent}: {parent: {id?: string; title?: string} | undefined}) {
  const actions = useContext(RowActionsContext);
  const title = parent?.title || t('a chat');
  return (
    <div className="chat-branch">
      <Split size={16} strokeWidth={1.75} aria-hidden />
      <span>
        {t('Branched from')}{' '}
        {parent?.id && actions?.openChat ? (
          <button type="button" className="chat-branch__link" onClick={() => actions.openChat!(parent.id!)}>
            {title}
          </button>
        ) : (
          title
        )}
        {/* What this branch found goes back to the chat it came from, as a chip in that chat's composer (6.2c). */}
        {parent?.id && actions?.addToChat ? (
          <>
            {' · '}
            <button type="button" className="chat-branch__link chat-branch__link--quiet" title={t('Add this chat to the next message in {1}', title)} onClick={() => actions.addToChat!(parent.id!)}>
              {t('Add to chat')}
            </button>
          </>
        ) : null}
      </span>
    </div>
  );
}

const NO_AVAILABLE = () => undefined;
const UNWATCHED = () => () => {};

/* See THIRD_PARTY.md for applicable source credits. */
function ModelHandoffDivider({row}: {row: Extract<Row, {type: 'model-handoff'}>}) {
  const errorActions = useContext(ErrorActionsContext);
  const available = useSyncExternalStore(errorActions?.available?.subscribe ?? UNWATCHED, errorActions?.available?.get ?? NO_AVAILABLE);
  const labelFor = (ref: {provider: string; modelId: string}) => {
    const found = modelOf(available, ref);
    return found?.shortName || found?.name || ref.modelId;
  };
  const fromName = labelFor(row.from);
  const toName = labelFor(row.to);
  const detail = row.pending ? t('Context ready') : row.mode === 'context-handoff' ? t('Context handed off') : undefined;
  return (
    <div className="chat-handoff" data-pending={row.pending || undefined} role="status" aria-label={t('Switched from {1} to {2}', fromName, toName)}>
      <span className="chat-handoff__pill">
        <span className="chat-handoff__model">
          <ProviderLogo provider={row.from.provider} size={14} />
          <span className="chat-handoff__name" dir="ltr" title={fromName}>{fromName}</span>
        </span>
        <ArrowRight className="chat-handoff__arrow" size={12} strokeWidth={1.75} aria-hidden />
        <span className="chat-handoff__model">
          <ProviderLogo provider={row.to.provider} size={14} />
          <span className="chat-handoff__name" dir="ltr" title={toName}>{toName}</span>
        </span>
        {detail ? <span className="chat-handoff__detail">{detail}</span> : null}
      </span>
    </div>
  );
}

/** The first row of a chat continued from another tool: "Continued from Claude Code · Nov 14", with the tool's mark, drawn
 * as a model handoff is. */
function SessionOriginDivider({row}: {row: Extract<Row, {type: 'session-origin'}>}) {
  const name = toolName(row.tool);
  const label = row.mode === 'copy' ? t('Copied from {1}', name) : t('Continued from {1}', name);
  // The day stamp under it already shows when; it is said only to a screen reader, which reads the row alone.
  const when = row.created === undefined ? undefined : shortDate(row.created);
  return (
    <div className="chat-handoff" role="note" aria-label={when ? `${label} · ${when}` : label}>
      <span className="chat-handoff__pill">
        <span className="chat-handoff__model">
          <ToolMark tool={row.tool} size={14} />
          <span className="chat-handoff__origin">{label}</span>
        </span>
      </span>
    </div>
  );
}

const SYSTEM_LABELS: Readonly<Record<string, string>> = {routine_trigger: t('Triggered by'), agent_message: t('Message from'), pull_request_watch: t('Pull request'), memory_signal: t('Memory')};
const COMPACTION_WORDS = {running: t('Context automatically compacting'), done: t('Context compacted'), failed: t('Compaction failed')} as const;

function goalWords(row: Extract<Row, {type: 'goal'}>): {label: string; detail: string | undefined} {
  if (row.event !== 'check') return row.event === 'set' ? {label: t('Goal set'), detail: row.objective} : {label: t('Goal resumed'), detail: undefined};
  const check: GoalCheckMessage = row.message, why = causeText({cause: check.cause, maxRounds: check.round});
  const label = check.status === 'done' ? t('Goal met') : check.status === 'blocked' ? t('Goal blocked') : check.status === 'paused' ? t('Goal paused')
    : check.phase === 'waiting' ? t('Waiting for background work') : t('Progress checked');
  return {label, detail: why && check.reason ? `${why}: ${check.reason}` : why ?? check.reason};
}

function formatVerifyDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 1000) return `${Math.max(0, Math.round(ms))}ms`;
  return ms < 60_000 ? `${(ms / 1000).toFixed(1)}s` : `${Math.floor(ms / 60_000)}m ${Math.round((ms % 60_000) / 1000)}s`;
}

/** Structured verification evidence rendered inside the expanded "Worked for…" drawer. */
function VerifyEvidenceCard({message}: {message: VerifyEvidenceMessage}) {
  const passedCount = message.checks.filter(check => check.passed).length;
  return (
    <div className="chat-verify" data-passed={message.passed}>
      <div className="chat-verify__head">
        {message.passed ? <Check size={14} strokeWidth={2} aria-hidden /> : <X size={14} strokeWidth={2} aria-hidden />}
        <span className="chat-verify__title">
          {message.passed
            ? t('Verified {1}/{2}', passedCount, message.checks.length)
            : t('Verification failed ({1}/{2} passed)', passedCount, message.checks.length)}
        </span>
        <span className="chat-verify__meta" dir="ltr">{formatVerifyDuration(message.durationMs)}</span>
      </div>
      <ul className="chat-verify__list">
        {message.checks.map((check, index) => (
          <li key={`${check.command}:${index}`} className="chat-verify__item" data-passed={check.passed}>
            <div className="chat-verify__row">
              <code className="chat-verify__cmd" dir="ltr">{check.command}</code>
              <span className="chat-verify__exit" dir="ltr">
                {check.timedOut ? t('timeout') : check.exitCode === 0 ? t('exit 0') : t('exit {1}', check.exitCode ?? '?')}
              </span>
              <span className="chat-verify__dur" dir="ltr">{formatVerifyDuration(check.durationMs)}</span>
            </div>
            {check.summary ? <p className="chat-verify__summary" dir="auto">{check.summary}</p> : null}
          </li>
        ))}
      </ul>
    </div>
  );
}

/** Left-aligned notice for messages sent by another agent (subagent, coder, swarm member), never styled as a user bubble. */
function AgentMessageNotice({parsed}: {parsed: ParsedAgentMessage}) {
  const [showsAll, setShowsAll] = useState(false);
  const find = useContext(FindContext);
  const lines = parsed.body.split('\n');
  const isLong = lines.length > AGENT_COLLAPSE_LINES || parsed.body.length > AGENT_COLLAPSE_CHARS;
  const isFound = Boolean(find) && normalFind(parsed.body).includes(find);
  const isExpanded = showsAll || isFound;
  const shownBody = !isLong || isExpanded
    ? parsed.body
    : (lines.length > AGENT_COLLAPSE_LINES ? lines.slice(0, AGENT_COLLAPSE_LINES).join('\n') : parsed.body.slice(0, AGENT_COLLAPSE_CHARS).trimEnd()) + '…';
  const sender = parsed.sender || t('Agent');
  const fullTitle = parsed.context ? `${sender} · ${parsed.context}` : sender;
  return (
    <div className="chat-agent-message" data-role="agent-message" data-relation={parsed.relation} role="note">
      <div className="chat-agent-message__head">
        <Bot className="chat-agent-message__icon" size={14} strokeWidth={1.75} aria-hidden />
        <span className="chat-agent-message__label">{t('Message from')}</span>
        <span className="chat-agent-message__sender" dir="ltr" title={fullTitle}>{sender}</span>
        {parsed.context ? <span className="chat-agent-message__context" dir="ltr" title={fullTitle}>· {parsed.context}</span> : null}
      </div>
      {shownBody ? <p className="chat-agent-message__body" dir="auto">{shownBody}</p> : null}
      {isLong && !isFound ? (
        <button type="button" className="chat-button chat-button--ghost chat-agent-message__toggle" onClick={() => setShowsAll(!showsAll)}>
          {showsAll ? t('Show less') : t('Show more')}
        </button>
      ) : null}
    </div>
  );
}

function Notice({row}: {row: Exclude<Row, {type: 'user-message' | 'assistant-activity' | 'error'}>}) {
  switch (row.type) {
    case 'verify-evidence':
      return <VerifyEvidenceCard message={row.message} />;
    case 'goal': {
      const {label, detail} = goalWords(row);
      return (
        <div className="chat-notice chat-notice--quiet" role="status">
          <Target size={16} strokeWidth={1.75} aria-hidden />
          {label}
          {detail ? <span className="chat-notice__detail">{detail}</span> : null}
        </div>
      );
    }
    case 'system-message':
      if (row.message.kind === 'agent_message' || isWrappedAgentMessage(row.message.content)) {
        return <AgentMessageNotice parsed={parseSystemAgentMessage(row.message)} />;
      }
      return (
        <div className="chat-system">
          <span className="chat-system__source">{SYSTEM_LABELS[row.message.kind]}</span>
          {row.message.content ? <p className="chat-system__bubble">{row.message.content}</p> : null}
        </div>
      );
    case 'compacting':
      return (
        <details className="chat-notice" data-status={row.status}>
          <summary data-active={row.status === 'running'}>{COMPACTION_WORDS[row.status]}</summary>
          {row.summary ? <p className="chat-notice__summary">{row.summary}</p> : null}
        </details>
      );
    case 'session-branch':
      return <BranchMarker parent={row.message.parentSession as {id?: string; title?: string} | undefined} />;
    case 'model-handoff':
      return <ModelHandoffDivider row={row} />;
    case 'session-origin':
      return <SessionOriginDivider row={row} />;
    case 'retrying':
      return <Retrying row={row} />;
    case 'reconnecting':
      return (
        <div className="chat-notice chat-notice--quiet" role="status">
          {t('Reconnecting…')}{row.lastError ? <span className="chat-notice__detail">{row.lastError}</span> : null}
        </div>
      );
  }
}

function UserMessageForChat({row}: {row: Row & {type: 'user-message'}}) {
  const chat = useContext(McpAppChat);
  const chatId = useSyncExternalStore(chat?.session.subscribe ?? UNWATCHED, () => chat?.session.get()?.id ?? 'default');
  return <UserMessage key={chatId} chatId={chatId} row={row} />;
}

function RowBody({row}: {row: Row}) {
  if (row.type === 'user-message') return <UserMessageForChat row={row} />;
  if (row.type === 'assistant-activity') return <RunRow row={row} />;
  if (row.type === 'error') return <ErrorBox message={row.message} />;
  return <Notice row={row} />;
}

/** A row that throws while it draws (a message of a shape this page doesn't know) is left as one quiet line; the rest
 * of the chat still draws. */
const rowFailed = () => <div className="chat-notice chat-notice--quiet" role="status">{t('This part of the chat can’t be shown.')}</div>;

/** Redrawn only when its row is a new object: the row model keeps an unchanged row's identity. */
export const RowView = memo(function RowView({row, onDrawn}: {row: Row; onDrawn: ((key: string) => void) | undefined}) {
  onDrawn?.(row.key);
  return <ErrorBoundary fallback={rowFailed}><RowBody row={row} /></ErrorBoundary>;
});
