// Inline proactive follow-up routine suggestion card rendered right below an assistant reply.
// Mutates nothing until the user clicks "Set routine"; persists scheduled/dismissed state per toolCallId.
import './followup-routine.css';
import {CalendarClock, CheckCircle2, ChevronDown, ChevronUp, Clock, ExternalLink, Undo2} from 'lucide-react';
import {useContext, useMemo, useState, useSyncExternalStore} from 'react';
import {messageOf} from '../../settings/toasts.ts';
import {t} from '../../strings/t.ts';
import {useChatQoL} from '../composer/qol-context.ts';
import {McpAppChat} from '../mcp/mcp-context.ts';
import type {ToolStep} from '../rows.ts';
import {RowActionsContext} from '../view/row-actions.ts';
import {
  buildFollowupRoutineInput,
  defaultFutureRunAt,
  followupSuggestionOf,
  formatFollowupDateTime,
  fromDateTimeLocalValue,
  isPastTime,
  isSameMinute,
  promptWithReferenceUrl,
  quickTimePresets,
  toDateTimeLocalValue,
  type FollowupSuggestion,
} from './followup-routine.ts';
import {
  clearFollowupState,
  readFollowupState,
  subscribeFollowupState,
  writeFollowupState,
  type FollowupCardState,
} from './followup-state.ts';

type CreatedRoutine = {
  id: string;
  name: string;
  revision?: number | null;
  parentSessionId?: string | null;
  nextRunAt?: string | null;
};

function usePersistedFollowup(toolCallId: string): FollowupCardState | undefined {
  const snapshot = useSyncExternalStore(
    subscribeFollowupState,
    () => {
      const state = readFollowupState(toolCallId);
      return state ? JSON.stringify(state) : '';
    },
  );
  return useMemo(() => (snapshot ? (JSON.parse(snapshot) as FollowupCardState) : undefined), [snapshot]);
}

function FollowupRoutineCard({suggestion}: {suggestion: FollowupSuggestion}) {
  const qol = useChatQoL();
  const rowActions = useContext(RowActionsContext);
  const chat = useContext(McpAppChat);
  const persisted = usePersistedFollowup(suggestion.toolCallId);

  // Remember a dismiss clicked during this view so the user can undo an accidental click,
  // while a previously dismissed card stays quietly hidden when the chat is reopened.
  const [dismissedHere, setDismissedHere] = useState(false);

  const [mountNow] = useState(() => new Date());
  const wasSuggestedInPast = isPastTime(suggestion.runAt, mountNow);
  const [selectedAt, setSelectedAt] = useState<Date>(() => (wasSuggestedInPast ? defaultFutureRunAt(mountNow) : suggestion.runAt));
  const [dateInput, setDateInput] = useState<string>(() => toDateTimeLocalValue(wasSuggestedInPast ? defaultFutureRunAt(mountNow) : suggestion.runAt));
  const [showsCustomPicker, setShowsCustomPicker] = useState(false);
  const [isEditingDetails, setEditingDetails] = useState(false);
  const [title, setTitle] = useState(suggestion.title);
  const [prompt, setPrompt] = useState(() => promptWithReferenceUrl(suggestion.prompt, suggestion.url));
  const [isBusy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const daemon = qol.daemon;
  const openSettings = qol.openSettings ?? rowActions?.openSettings;
  const presets = useMemo(() => quickTimePresets(mountNow), [mountNow]);

  if (persisted?.status === 'dismissed') {
    if (!dismissedHere) return null;
    return (
      <div className="chat-followup chat-followup--dismissed" role="status">
        <p className="chat-followup__dismissed-text">{t('Follow-up routine dismissed.')}</p>
        <button
          type="button"
          className="kit-button kit-button--ghost kit-button--xs"
          onClick={() => {
            clearFollowupState(suggestion.toolCallId);
            setDismissedHere(false);
          }}
        >
          <Undo2 size={13} strokeWidth={1.75} aria-hidden />
          {t('Undo')}
        </button>
      </div>
    );
  }

  const resolveAccountAndProfile = async () => {
    if (!daemon) throw new Error(t('Daemon is unavailable.'));
    const binding = await daemon.binding();
    const accountId = qol.accountId ?? binding.accountId;
    return {accountId, fallbackProfileId: binding.browserProfile?.profileId};
  };

  if (persisted?.status === 'scheduled') {
    const scheduledDate = new Date(persisted.runAt);
    const whenLabel = Number.isFinite(scheduledDate.getTime())
      ? formatFollowupDateTime(scheduledDate, new Date())
      : persisted.runAt;

    const handleUndo = async () => {
      if (!daemon || isBusy) return;
      setBusy(true);
      setError('');
      try {
        const {accountId} = await resolveAccountAndProfile();
        try {
          await daemon.mutate('routines.delete', {
            accountId,
            routineId: persisted.routineId,
            revision: persisted.revision ?? null,
          });
        } catch (deleteError) {
          // If the routine was already removed from Settings › Routines, still clear local state cleanly.
          const text = messageOf(deleteError);
          if (!/routine not found/i.test(text)) throw deleteError;
        }
        clearFollowupState(suggestion.toolCallId);
        qol.notify?.('success', t('Routine removed.'));
      } catch (undoError) {
        setError(messageOf(undoError) || t('Could not remove routine.'));
      } finally {
        setBusy(false);
      }
    };

    return (
      <section className="chat-followup chat-followup--confirmed" aria-label={t('Scheduled follow-up routine')}>
        <div className="chat-followup__confirmed-main">
          <CheckCircle2 className="chat-followup__confirmed-icon" size={16} strokeWidth={1.75} aria-hidden />
          <div className="chat-followup__confirmed-text">
            <p className="chat-followup__confirmed-status">{t('Routine scheduled for {1}', whenLabel)}</p>
            <p className="chat-followup__confirmed-name" title={persisted.routineName}>{persisted.routineName}</p>
            {error ? <p className="chat-followup__error" role="alert">{error}</p> : null}
          </div>
        </div>
        <div className="chat-followup__confirmed-actions">
          {openSettings ? (
            <button
              type="button"
              className="kit-button kit-button--secondary kit-button--xs"
              disabled={isBusy}
              onClick={() => openSettings('routines')}
            >
              {t('View in Routines')}
              <ExternalLink size={12} strokeWidth={1.75} aria-hidden />
            </button>
          ) : null}
          {daemon ? (
            <button
              type="button"
              className="kit-button kit-button--ghost kit-button--xs"
              disabled={isBusy}
              aria-busy={isBusy}
              onClick={() => void handleUndo()}
            >
              <Undo2 size={13} strokeWidth={1.75} aria-hidden />
              {t('Undo')}
            </button>
          ) : null}
        </div>
      </section>
    );
  }

  const pickTime = (next: Date) => {
    setSelectedAt(next);
    setDateInput(toDateTimeLocalValue(next));
    setError('');
  };

  const selectedIsPast = isPastTime(selectedAt, new Date());
  const canSchedule = Boolean(daemon) && !isBusy && title.trim().length > 0 && prompt.trim().length > 0 && !selectedIsPast;
  const formattedSelected = formatFollowupDateTime(selectedAt, mountNow);

  const handleSchedule = async () => {
    if (!daemon || isBusy) return;
    if (isPastTime(selectedAt, new Date())) {
      setError(t('Choose a future date and time.'));
      return;
    }
    if (!title.trim() || !prompt.trim()) {
      setError(t('Add a title and instructions to continue.'));
      return;
    }
    setBusy(true);
    setError('');
    try {
      const {accountId, fallbackProfileId} = await resolveAccountAndProfile();
      const session = chat?.session.get();
      const input = buildFollowupRoutineInput({
        accountId,
        title,
        prompt,
        runAt: selectedAt,
        permissionMode: suggestion.permissionMode,
        session: session ? {
          projectId: session.projectId,
          model: session.model,
          permissionMode: session.permissionMode,
          browserBinding: session.browserBinding,
        } : undefined,
        fallbackProfileId,
      });
      const created = (await daemon.mutate('routines.create', input)) as CreatedRoutine;
      writeFollowupState(suggestion.toolCallId, {
        status: 'scheduled',
        routineId: created.id,
        routineName: created.name || title.trim(),
        runAt: created.nextRunAt || selectedAt.toISOString(),
        revision: created.revision ?? null,
        parentSessionId: created.parentSessionId ?? null,
        updatedAt: Date.now(),
      });
      qol.notify?.('success', t('Routine scheduled for {1}', formatFollowupDateTime(selectedAt, new Date())));
    } catch (createError) {
      setError(messageOf(createError) || t('Could not schedule routine.'));
    } finally {
      setBusy(false);
    }
  };

  const handleDismiss = () => {
    setDismissedHere(true);
    writeFollowupState(suggestion.toolCallId, {status: 'dismissed', updatedAt: Date.now()});
  };

  return (
    <section className="chat-followup" aria-label={t('Follow-up routine suggestion')}>
      <div className="chat-followup__header">
        <CalendarClock className="chat-followup__icon" size={16} strokeWidth={1.75} aria-hidden />
        <p className="chat-followup__question">{t('Want me to set a routine to handle this on {1}?', formattedSelected)}</p>
      </div>

      <div className="chat-followup__summary">
        <p className="chat-followup__title">{title.trim() || suggestion.title}</p>
        {suggestion.reason ? <p className="chat-followup__reason">{suggestion.reason}</p> : null}
        {wasSuggestedInPast ? (
          <p className="chat-followup__past-note">
            {t('Suggested time ({1}) has passed. Pick a new time to schedule it.', formatFollowupDateTime(suggestion.runAt, mountNow))}
          </p>
        ) : null}
      </div>

      <div className="chat-followup__schedule">
        <div className="chat-followup__presets" role="group" aria-label={t('Schedule time')}>
          {presets.map(preset => (
            <button
              key={preset.id}
              type="button"
              className="chat-followup__preset"
              aria-pressed={isSameMinute(selectedAt, preset.at)}
              disabled={isBusy}
              onClick={() => {
                pickTime(preset.at);
                setShowsCustomPicker(false);
              }}
            >
              {preset.label}
            </button>
          ))}
          <button
            type="button"
            className="chat-followup__preset"
            aria-pressed={showsCustomPicker}
            aria-expanded={showsCustomPicker}
            disabled={isBusy}
            onClick={() => setShowsCustomPicker(open => !open)}
          >
            <Clock size={12} strokeWidth={1.75} aria-hidden />
            {t('Custom…')}
          </button>
        </div>

        {showsCustomPicker ? (
          <div className="chat-followup__picker">
            <input
              type="datetime-local"
              className="kit-input chat-followup__datetime"
              aria-label={t('Follow-up date and time')}
              disabled={isBusy}
              value={dateInput}
              onChange={event => {
                const raw = event.target.value;
                setDateInput(raw);
                const parsed = fromDateTimeLocalValue(raw);
                if (parsed) {
                  setSelectedAt(parsed);
                  setError(isPastTime(parsed, new Date()) ? t('Choose a future date and time.') : '');
                }
              }}
            />
          </div>
        ) : null}
      </div>

      {isEditingDetails ? (
        <div className="chat-followup__editor">
          <label className="chat-followup__field">
            <span className="chat-followup__field-label">{t('Title')}</span>
            <input
              type="text"
              className="kit-input"
              aria-label={t('Routine title')}
              disabled={isBusy}
              value={title}
              onChange={event => {
                setTitle(event.target.value);
                if (error) setError('');
              }}
            />
          </label>
          <label className="chat-followup__field">
            <span className="chat-followup__field-label">{t('Instructions')}</span>
            <textarea
              className="kit-input chat-followup__prompt"
              aria-label={t('Routine instructions')}
              rows={3}
              disabled={isBusy}
              value={prompt}
              onChange={event => {
                setPrompt(event.target.value);
                if (error) setError('');
              }}
            />
          </label>
        </div>
      ) : null}

      {error ? (
        <p className="chat-followup__error" role="alert">
          {error}
        </p>
      ) : selectedIsPast ? (
        <p className="chat-followup__error" role="alert">
          {t('Choose a future date and time.')}
        </p>
      ) : null}

      <div className="chat-followup__actions">
        <button
          type="button"
          className="kit-button kit-button--default kit-button--sm"
          disabled={!canSchedule}
          aria-busy={isBusy}
          onClick={() => void handleSchedule()}
        >
          {isBusy ? t('Scheduling…') : t('Set routine')}
        </button>
        <button
          type="button"
          className="kit-button kit-button--ghost kit-button--sm"
          aria-expanded={isEditingDetails}
          disabled={isBusy}
          onClick={() => setEditingDetails(open => !open)}
        >
          {isEditingDetails ? <ChevronUp size={14} strokeWidth={1.75} aria-hidden /> : <ChevronDown size={14} strokeWidth={1.75} aria-hidden />}
          {t('Edit')}
        </button>
        <span className="chat-followup__spacer" />
        <button
          type="button"
          className="kit-button kit-button--ghost kit-button--sm"
          disabled={isBusy}
          onClick={handleDismiss}
        >
          {t('Dismiss')}
        </button>
      </div>
    </section>
  );
}

/** Renders all valid follow-up routine suggestion cards for an assistant run. */
export function FollowupRoutineCards({steps}: {steps: readonly ToolStep[]}) {
  const suggestions = steps
    .map(followupSuggestionOf)
    .filter((item): item is FollowupSuggestion => item !== undefined);
  if (!suggestions.length) return null;
  return (
    <div className="chat-followups">
      {suggestions.map(suggestion => (
        <FollowupRoutineCard key={suggestion.toolCallId} suggestion={suggestion} />
      ))}
    </div>
  );
}
