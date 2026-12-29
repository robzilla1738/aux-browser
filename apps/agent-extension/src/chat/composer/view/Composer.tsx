import './attachment-actions.css';
import {ArrowUp, FolderInput, Ghost, GripVertical, Paperclip, PencilLine, Quote, Square, X} from 'lucide-react';
import {lazy, Suspense, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ClipboardEvent, type DragEvent, type ReactNode} from 'react';
import {flushSync} from 'react-dom';
import type {Chat} from '../../session/store.ts';
import {isFollowedSelection, queueOf} from '../../session/store.ts';
import {messageKey, type Message} from '../../messages.ts';
import type {Access} from '../access.ts';
import {attachedFiles, carriesPictures, droppedFiles, FOLDER_DROP_NOTICE, isLongPastedText, PASTED_TEXT_FROM, pastedText, removesLastBadge, textAsBase64} from '../attachments.ts';
import {recalledEntry, richHistoryOf, type RichHistory} from '../draft.ts';
import {
  createLocalWhisperDictation,
  fetchDictationStatus,
  isDaemonSttReady,
  readDictationPreferences,
  subscribeDictationPreferences,
  subscribeSpeechConfigChanged,
  writeDictationPreferences,
  type DictationApi,
  type DictationPreferences,
} from '../dictation-api.ts';
import {activeDictationEngineLabel, type DictationStatus} from '../../../settings/pages/voice.ts';
import {useChatQoL} from '../qol-context.ts';
import {useChatMcp} from '../chat-mcp.ts';
import type {McpPrompt, MenuItem} from '../menus.ts';
import {contextMentions, mcpPromptList} from '../context-mentions.ts';
import {rememberPrompt} from '../prompt-history.ts';
import {OPEN_BRANCHES_EVENT} from '../../session/SessionPills.tsx';
import {isStopping} from '../phase.ts';
import {canActOnQueue, type Queued} from '../queue.ts';
import {activatesSkill, chipAttachments, textWithoutSkill} from '../pills.ts';
import {hasNoModel, noModelPointer} from '../no-model.ts';
import {returnIntent, runningSendWords} from '../send.ts';
import {dismissSuggestion, suggestionOf} from '../suggestion.ts';
import {AttachmentChip, ReadingFileChip} from '../../view/AttachmentChip.tsx';
import {RichEditorContext, type RichModule} from '../rich/context.ts';
import {tokenParts, type Token} from '../rich/query.ts';
import type {RichField as RichFieldComponent, RichHandle} from '../rich/RichField.tsx';
import {preloadMarkdown} from '../../view/Markdown.tsx';
import {DictateButton, DictationView, useDictation} from './Dictation.tsx';
import {Confirm, Dialog} from '../../../settings/kit/Kit.tsx';
import {GoalLine} from './Goal.tsx';
import {BuildPlanItem} from './Plan.tsx';
import {screenApi, screenAttachments, screenEvidence, screenEvidenceId} from '../../../platform/screen-selection.ts';
import {AccessMenu, MenuSurfaceContext, ModelMenu, PlusMenu, type AttachChoices, type ProjectChoice, type ProjectPicker} from './Menus.tsx';
import {t} from '../../../strings/t.ts';
import type {MentionList} from '../mentions.ts';
import {changesCodexConnection, modelAllowed, modelOf, projectModelChoice, projectModels, providerName, type ModelChoice} from '../models.ts';
import {chatAgents} from '../agents.ts';
import {AgentMenu} from './AgentMenu.tsx';
import {ControlsBelow} from './ControlsBelow.tsx';
import {ComposerNotice} from './ComposerNotice.tsx';
import {WorkspaceMenu} from './WorkspaceMenu.tsx';
import {folderLabel, startOf} from '../workspace.ts';
import {SuggestionList} from './SuggestionList.tsx';
import {useSuggestions} from './use-suggestions.ts';
import {chatActionsVersion, offeredChatActions, runChatAction, subscribeChatActions, useChatActions, type ChatActionId} from '../../chat-actions.ts';
import {actionFor} from '../../keys/keymap.ts';
import {useKeymap} from '../../keys/use-keymap.ts';
import {INIT_PROMPT, SLASH_ACTIONS} from '../menus.ts';
import {useInlineReferences} from './use-inline-references.ts';
import {Pill} from '../../view/Pill.tsx';
import {Keycaps} from '../../../kit/Keycaps.tsx';
import {chordKeys} from '../../../kit/shortcut.ts';
import {useTooltip} from '../../../kit/Tooltip.tsx';

const EMPTY_MESSAGES: readonly Message[] = [];
const EMPTY_QUEUE: readonly Queued[] = [];

const SuspensionCard = lazy(() => import('./Suspension.tsx').then(module => ({default: module.SuspensionCard})));
const SavedPrompts = lazy(() => import('./SavedPrompts.tsx').then(module => ({default: module.SavedPrompts})));
const PromptHistoryDialog = lazy(() => import('./PromptHistoryDialog.tsx').then(module => ({default: module.PromptHistoryDialog})));
const McpPromptArgsDialog = lazy(() => import('./McpPromptArgsDialog.tsx').then(module => ({default: module.McpPromptArgsDialog})));
const ShortcutSheet = lazy(() => import('./ShortcutSheet.tsx').then(module => ({default: module.ShortcutSheet})));
const ReproRecordingBar = lazy(() => import('../../repro/ReproRecorder.tsx').then(module => ({default: module.ReproRecordingBar})));
const ReproSummaryCard = lazy(() => import('../../repro/ReproRecorder.tsx').then(module => ({default: module.ReproSummaryCard})));
let activeComposerRepro = false;

/** A key press as both fields give it. */
/** The providers that are a coding tool's CLI with a session it can resume (the import lane's continue/tools.ts `TOOLS`). */
const CODING_AGENT_PROVIDERS = new Set(['claude-code', 'openai-codex', 't3-code', 'opencode-cli', 'cursor-cli', 'grok-cli', 'droid-cli', 'pi-cli', 'muse-cli', 'gemini-cli', 'copilot-cli', 'kiro-cli', 'antigravity-cli']);
const isCodingAgent = (provider: string | undefined): boolean => provider !== undefined && (CODING_AGENT_PROVIDERS.has(provider) || provider.startsWith('openai-codex'));

type KeyPress = {key: string; code?: string; repeat?: boolean; shiftKey: boolean; altKey: boolean; metaKey: boolean; ctrlKey: boolean; isComposing: boolean; preventDefault(): void; stopPropagation(): void};

export type ComposerProps = {
  chat: Chat;
  placeholder: string;
  /** What `@` offers: the open tabs and the chat's own. */
  mentionable?: readonly MenuItem[];
  /** What `@` offers beyond `mentionable`: the open tabs and the chat's own (mentions.ts), asked as the list opens. */
  mentions?: () => Promise<MentionList>;
  /** More controls after the access mode under the card, from the page around the chat (the mini popup's sign-ins). */
  footerExtras?: ReactNode;
  /** What follows the model and effort under the card (the context meter, 10.1). */
  footerEnd?: ReactNode;
  /** `/new` belongs to the page around the chat, and is offered where the page takes it. */
  onCommand?(command: 'new', rest: string): void;
  /** What the + menu offers beyond files: incognito and the folder picker, by host. */
  attach?: AttachChoices;
  /** Lets a transient window distinguish the system chooser from focus leaving the app. */
  onFilePickerChange?(isOpen: boolean): void;
  /** The account's Projects, where the host offers a new chat the choice. */
  projects?: readonly ProjectChoice[];
  /** A new chat that can pick or make its Project from the menu, which the page may also open (Menus.tsx). */
  projectPicker?: Omit<ProjectPicker, 'onChosen'>;
  isCompact?: boolean;
  isMiniPopup?: boolean;
  autoFocus?: boolean;
  /** Settings → Models, from the model menu's foot, where the host can open it. */
  onModelSettings?(): void;
};

const useSlice = <Value,>(slice: {get(): Value; subscribe(listener: () => void): () => void}) => useSyncExternalStore(slice.subscribe, slice.get);

type ComposerAction =
  | {kind: 'send'; label: string; tip: ReactNode; disabled: boolean; busy: boolean}
  | {kind: 'stop'; busy: boolean; stop(): void};

/** Keep the hit target and keyboard focus in place through submit and completion. */
function PrimaryButton({action}: {action: ComposerAction}) {
  const tooltip = useTooltip(action.kind === 'send' ? action.tip : undefined);
  const stopping = action.kind === 'stop';
  return <>
    <button
      type={stopping ? 'button' : 'submit'}
      className="kit-button kit-button--default kit-button--icon kit-button--pill composer-send"
      aria-label={stopping ? t('Stop') : action.label}
      aria-busy={action.busy || undefined}
      title={stopping ? (action.busy ? t('Stopping…') : t('Stop')) : undefined}
      disabled={stopping ? action.busy : action.disabled}
      onClick={stopping ? event => {
        event.preventDefault();
        action.stop();
      } : undefined}
      {...tooltip.trigger}
    >
      {stopping ? (action.busy ? <span className="kit-spinner" /> : <Square size={16} strokeWidth={1.75} fill="currentColor" aria-hidden />)
        : <ArrowUp size={21} strokeWidth={2.15} aria-hidden />}
    </button>
    {tooltip.tip}
  </>;
}

/** Interactive citation chip for quoted assistant passages: supports jump-back on click and inline editable note. */
function QuoteChip({
  attachment,
  onJump,
  onSaveNote,
  onRemove,
}: {
  attachment: import('../../messages.ts').Attachment;
  onJump?(): void;
  onSaveNote(note: string): void;
  onRemove(): void;
}) {
  const quoteText = typeof attachment.text === 'string' ? attachment.text.trim().replace(/\s+/g, ' ') : '';
  const savedNote = typeof attachment.note === 'string' ? attachment.note : '';
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(savedNote);
  const label = quoteText.length > 56 ? `${quoteText.slice(0, 53)}…` : quoteText || t('Cited passage');
  const commit = () => {
    onSaveNote(draft.trim());
    setEditing(false);
  };
  return (
    <span className="chip chip--quote" title={quoteText}>
      <span className="chip__thumbnail" aria-hidden>
        <Quote size={15} strokeWidth={1.75} />
      </span>
      <span className="chip__text">
        <button
          type="button"
          className="chip__jump"
          title={onJump ? t('Jump to cited passage') : quoteText}
          onClick={() => onJump?.()}
        >
          <span className="chip__name">“{label}”</span>
        </button>
        {editing ? (
          <input
            type="text"
            className="chip__note-input"
            autoFocus
            placeholder={t('Add note…')}
            aria-label={t('Citation note')}
            value={draft}
            onChange={event => setDraft(event.target.value)}
            onBlur={commit}
            onKeyDown={event => {
              if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
                event.preventDefault();
                commit();
              } else if (event.key === 'Escape') {
                event.preventDefault();
                setDraft(savedNote);
                setEditing(false);
              }
            }}
          />
        ) : (
          <span className="chip__detail">{savedNote || t('Cited passage')}</span>
        )}
      </span>
      <button
        type="button"
        className="kit-button kit-button--ghost kit-button--icon-xs chip__note-btn"
        aria-label={savedNote ? t('Edit note') : t('Add note')}
        title={savedNote ? t('Edit note') : t('Add note')}
        onClick={() => { setDraft(savedNote); setEditing(true); }}
      >
        <PencilLine size={12} strokeWidth={1.75} aria-hidden />
      </button>
      <button
        type="button"
        className="kit-button kit-button--ghost kit-button--icon-xs chip__remove"
        aria-label={t('Remove {1}', label)}
        onClick={onRemove}
      >
        <X size={12} strokeWidth={1.75} aria-hidden />
      </button>
    </span>
  );
}

export function Composer({chat, placeholder, mentionable = [], mentions, footerExtras, footerEnd, onCommand, attach = {}, onFilePickerChange, projects, projectPicker, isCompact = false, isMiniPopup = false, autoFocus = false, onModelSettings}: ComposerProps) {
  const qol = useChatQoL();
  const composer = useSlice(chat.composer);
  const session = useSlice(chat.session);
  const inventory = useSlice(chat.models);
  const modelPolicy = useSlice(chat.modelPolicy);
  const models = useMemo(() => projectModels(inventory, modelPolicy), [inventory, modelPolicy]);
  const defaults = useSlice(chat.defaults);
  const whileRunning = useSlice(chat.followUpBehavior);
  const agentFiles = useSlice(chat.agentFiles);
  const skills = useSlice(chat.skills);
  // A boolean, so a frame of the stream that does not change it does not draw the composer again.
  const isStreaming = useSyncExternalStore(chat.transcript.subscribe, () => chat.transcript.get().stream.isStreaming);
  const field = useRef<HTMLTextAreaElement>(null);
  const card = useRef<HTMLDivElement>(null);
  const loadRich = useContext(RichEditorContext);
  const [rich, setRich] = useState<{module: RichModule; Field: typeof RichFieldComponent}>();
  const [wantsRich, setWantsRich] = useState(() => isMiniPopup);
  const requestRich = useCallback(() => setWantsRich(true), []);
  const hadFieldFocus = useRef(false);
  const isAutoFocusing = useRef(false);
  const caretRef = useRef(0);
  const richHandle = useRef<RichHandle>(null);
  useLayoutEffect(() => {
    const restoreFocus = hadFieldFocus.current;
    if (!autoFocus && !restoreFocus) return;
    // The rich editor takes the plain field's place when it loads: it takes the keyboard from that field or from
    // nothing, never from a menu opened meanwhile (a new chat that picks its Project first).
    const active = document.activeElement;
    if (active && active !== document.body && active !== field.current) return;
    if (rich && richHandle.current) {
      hadFieldFocus.current = false;
      richHandle.current.focus();
      if (restoreFocus) richHandle.current.setCaret(caretRef.current);
    } else if (autoFocus) {
      isAutoFocusing.current = true;
      field.current?.focus();
      isAutoFocusing.current = false;
    }
  }, [autoFocus, rich]);
  const dictationOffered = useDictation();
  const [dictationPrefs, setDictationPrefs] = useState<DictationPreferences>(() => readDictationPreferences());
  const dictationPrefsRef = useRef(dictationPrefs);
  dictationPrefsRef.current = dictationPrefs;
  useEffect(() => {
    return subscribeDictationPreferences(() => {
      const fresh = readDictationPreferences();
      setDictationPrefs(fresh);
      dictationPrefsRef.current = fresh;
    });
  }, []);
  const updateDictationPrefs = useCallback((next: DictationPreferences) => {
    setDictationPrefs(next);
    dictationPrefsRef.current = next;
    writeDictationPreferences(next);
  }, []);
  const [speechStatus, setSpeechStatus] = useState<DictationStatus>();
  const accountIdRef = useRef(qol.accountId);
  accountIdRef.current = qol.accountId;
  const refreshSpeechStatus = useCallback(() => {
    if (isMiniPopup || !qol.daemon) return;
    void fetchDictationStatus(qol.daemon, qol.accountId).then(status => {
      if (status) setSpeechStatus(status);
    });
  }, [isMiniPopup, qol.accountId, qol.daemon]);
  useEffect(() => {
    refreshSpeechStatus();
    if (isMiniPopup || !qol.daemon || typeof window === 'undefined') return;
    const onVisibility = () => {
      if (document.visibilityState === 'visible') refreshSpeechStatus();
    };
    const unsubscribeConfig = subscribeSpeechConfigChanged(refreshSpeechStatus);
    window.addEventListener('focus', refreshSpeechStatus);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      unsubscribeConfig();
      window.removeEventListener('focus', refreshSpeechStatus);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [isMiniPopup, qol.daemon, refreshSpeechStatus]);
  const daemonSttMode = speechStatus?.config?.stt?.mode ?? 'system';
  const usesDaemonStt = isDaemonSttReady(speechStatus);
  const localWhisperApi = useMemo(
    () => (isMiniPopup || !qol.daemon ? undefined : createLocalWhisperDictation(qol.daemon, () => dictationPrefsRef.current, () => accountIdRef.current)),
    [isMiniPopup, qol.daemon],
  );
  const dictationEngineLabel = activeDictationEngineLabel(speechStatus);
  const canDictate = !isMiniPopup && Boolean(dictationOffered || (usesDaemonStt && localWhisperApi));
  const [activeDictationApi, setActiveDictationApi] = useState<DictationApi>();
  const [isDictating, setDictating] = useState(false);
  const isDictatingRef = useRef(false);
  isDictatingRef.current = isDictating;
  const [isStartingDictation, setStartingDictation] = useState(false);
  const [dictationStopSignal, setDictationStopSignal] = useState(0);
  const [dictationStopOnMount, setDictationStopOnMount] = useState(false);
  const [showsSavedPrompts, setShowsSavedPrompts] = useState(false);
  const [showsShortcuts, setShowsShortcuts] = useState(false);
  const forceInlinePasteUntil = useRef(0);
  const [connectionChange, setConnectionChange] = useState<{model: ModelChoice; from: string}>();
  const chooseModel = (model: ModelChoice) => {
    const from = session?.model?.provider;
    if (from && changesCodexConnection(from, model.provider)) setConnectionChange({model, from});
    else void chat.setModel(model);
  };
  const pendingDictation = useRef<{cancelled: boolean; stopAfterStart: boolean}>(undefined);
  useEffect(() => () => {
    if (pendingDictation.current) pendingDictation.current.cancelled = true;
  }, []);
  const startDictation = async () => {
    if (!canDictate || isDictating || pendingDictation.current) return;
    const request = {cancelled: false, stopAfterStart: false};
    pendingDictation.current = request;
    setDictationStopOnMount(false);
    setStartingDictation(true);
    try {
      const vocabulary = await chat.readDictationVocabulary();
      if (request.cancelled) return;
      const useDaemonCapture = usesDaemonStt
        && localWhisperApi
        && typeof navigator !== 'undefined'
        && Boolean(navigator.mediaDevices?.getUserMedia);
      let chosen: DictationApi | undefined;
      if (useDaemonCapture && localWhisperApi) {
        try {
          await localWhisperApi.start(vocabulary);
          chosen = localWhisperApi;
        } catch (localError) {
          // Never silently fall back to macOS when a Custom API endpoint was explicitly chosen.
          if (daemonSttMode === 'custom' || !dictationOffered) throw localError;
        }
      }
      if (!chosen && daemonSttMode !== 'custom' && dictationOffered) {
        await dictationOffered.start(vocabulary);
        chosen = dictationOffered;
      }
      if (!chosen) throw new Error(t('Dictation couldn’t start.'));
      if (request.cancelled) {
        if (chosen.discard) chosen.discard();
        else await chosen.stop().catch(() => {});
      } else {
        setActiveDictationApi(chosen);
        setDictationStopOnMount(request.stopAfterStart);
        isDictatingRef.current = true;
        setDictating(true);
      }
    } catch (error) {
      if (!request.cancelled) chat.notify((error instanceof Error && error.message) || t('Dictation couldn’t start.'));
    } finally {
      pendingDictation.current = undefined;
      if (!request.cancelled) setStartingDictation(false);
    }
  };
  const handleDictationHoldRelease = () => {
    if (pendingDictation.current) {
      pendingDictation.current.stopAfterStart = true;
      return;
    }
    if (isDictatingRef.current) setDictationStopSignal(n => n + 1);
  };
  const [caret, setCaret] = useState(0);
  caretRef.current = caret;
  // Text set from outside the field (a restored draft, history, a cleared send) puts the caret at its end.
  const typedHere = useRef('');
  // Typing over a suggested next prompt dismisses it.
  const [fileNotice, setFileNotice] = useState('');
  // An edit also takes away the alert about a file that was not taken (5).
  const typed = (text: string, at: number) => ((typedHere.current = text), setFileNotice(''), text && suggestion && dismissed(suggestion.key), references.edited(text), chat.typed(text), setCaret(at));
  const history = useRef<RichHistory>(undefined);
  const historyAttachmentIds = useRef<string[]>([]);

  const {input, attachments, sender} = composer;
  const references = useInlineReferences(chat, input.text, attachments);
  useEffect(() => void (input.text === typedHere.current ? undefined : ((typedHere.current = input.text), setCaret(input.text.length))), [input.text]);
  // A startup queue can still contain the first prompt after it reached the transcript.
  // Only re-render when a queued user message actually lands in the transcript, not on every assistant/tool message_end.
  const queuedMessages = session?.queuedMessages;
  const queueDeliveryMask = useSyncExternalStore(chat.transcript.subscribe, () => {
    if (!queuedMessages?.length) return '';
    const messages = chat.transcript.get().stream.messages;
    let mask = '';
    for (const queued of queuedMessages) {
      if (queued.role !== 'user') continue;
      const key = messageKey(queued);
      mask += messages.some(msg => msg.role === 'user' && messageKey(msg) === key) ? '1' : '0';
    }
    return mask;
  });
  const queue = useMemo<readonly Queued[]>(() => (queuedMessages?.length ? queueOf(session, chat.transcript.get().stream.messages) : EMPTY_QUEUE), [session, queuedMessages, queueDeliveryMask]);
  const isRunning = chat.chatState() === 'running';
  const idleMessages = useSyncExternalStore(chat.transcript.subscribe, () => (!isRunning && !isStreaming ? chat.transcript.get().stream.messages : EMPTY_MESSAGES));
  const isBusyStopping = isStopping(sender);
  const hasDraft = input.text.trim() !== '' || attachments.some(each => each.type !== 'tab' && !isFollowedSelection(each.id)) || input.editing !== undefined;
  const showsStop = (isRunning || isStreaming || isBusyStopping) && !hasDraft;
  const choices = useSyncExternalStore(chat.choices.subscribe, chat.choices.get);
  // The chat could not be opened (a changed or revoked account, a chat that is gone): said here, on every page, with Retry.
  const openFailure = useSyncExternalStore(chat.openFailure.subscribe, chat.openFailure.get);
  // Where a new chat works: a folder within its Project (Work in folder), and Local or New worktree.
  const projectStart = useSlice(chat.projectStart);
  const worktreeFailure = useSlice(chat.worktreeFailure);
  const newStart = session ? undefined : startOf(choices, projectStart);
  const canWorkIn = !session && !attach.incognito?.isOn;
  const hasPictures = carriesPictures(attachments);
  const evidence = screenEvidence(attachments);
  const chips = chipAttachments(input.text, attachments).filter(file => !evidence.includes(file));
  const currentModel = session ? session.model : (choices.model ?? projectModelChoice(inventory, defaults.model, modelPolicy));
  const mcpChoices = useChatMcp(chat, isMiniPopup ? undefined : qol.daemon, currentModel?.provider); // Per-chat MCP servers
  const model = modelOf(inventory, currentModel);
  const modelNotice = modelPolicy?.allowedProviders.length && inventory?.length && !models?.length ? t('No allowed provider is currently available for this Project.') :
    currentModel && !modelAllowed(modelPolicy, currentModel) ? t('Choose a provider allowed in this Project.') :
    currentModel && modelPolicy?.preferred && inventory && !model ? t('The preferred model is unavailable. Choose an available model for this chat.') :
    !session && !choices.model && modelPolicy?.preferred ? t('Using the Project’s preferred model') : undefined;
  const cli = useSlice(chat.cliStatus), advertised = cli?.runtime;
  const providerRuntime = advertised?.provider === currentModel?.provider && advertised?.modelId === currentModel?.modelId ? advertised : undefined;
  const provider = providerRuntime ? {runtime: providerRuntime, name: model?.name ?? providerRuntime.provider} : undefined;
  const access: Access = session ? {mode: session.permissionMode ?? 'guard', finalConfirm: session.runtimeConfig?.finalConfirm ?? false} : chat.newAccess();
  // Plan mode (7.2), on any engine: a new chat's goes with its first message.
  const isPlanning = useSlice(chat.plan);
  const planSwitch = {plan: {isOn: isPlanning, buildItem: isPlanning && <BuildPlanItem chat={chat} />, onChange: (isOn: boolean) => void chat.setPlan(isOn)}};
  // The chat's own actions a shortcut, a slash command or ⌘K asks for (chat-actions.ts): plan mode and the two menus.
  const keymap = useKeymap(qol.daemon);
  const [asked, setAsked] = useState({model: 0, access: 0});
  const ask = (menu: 'model' | 'access') => setAsked(current => ({...current, [menu]: current[menu] + 1}));
  useChatActions(session?.id, {'plan-mode': () => void chat.setPlan(!chat.plan.get()), model: () => ask('model'), access: () => ask('access')});
  // A new chat's worktree shortcut switches it between Local and New worktree (an open chat's is the Code card's).
  useChatActions(undefined, newStart?.git ? {worktree: () => chat.setWorkspace(newStart.workspace === 'worktree' ? 'local' : 'worktree')} : {});
  // What the rest of the page takes for this chat now, so `/commit` and the like are offered only where they act.
  useSyncExternalStore(subscribeChatActions, chatActionsVersion);
  const pageTakes = (action: ChatActionId) => offeredChatActions(session?.id).has(action);
  // The person's agents and commands, for the chat's Project; read again when it changes.
  const projectId = session ? (session.projectId ?? null) : choices.projectId;
  useEffect(() => void chat.readAgentFiles(), [chat, session?.id, projectId]);
  const agents = chatAgents(agentFiles);
  const currentAgent = session ? session.runtimeConfig?.agent : choices.agent;
  const runtimeOptions = session ? session.runtimeConfig : choices;
  // A waiting chat shows what it waits on in place of the input (12).
  const waiting = session?.status === 'suspended' && session.suspension ? session.suspension : undefined;
  const canQueueAct = canActOnQueue({isActionInFlight: composer.isQueueActionInFlight, isEditing: input.editing !== undefined, isSuspended: session?.status === 'suspended'});
  const [queueDrag, setQueueDrag] = useState<{from: number; over?: number}>();
  const queueDragIndex = queue.findIndex(each => each.timestamp === queueDrag?.from);
  const moveQueued = (event: DragEvent<HTMLElement>, target: number) => {
    if (!queueDrag || !canQueueAct || queueDragIndex < 0 || queueDrag.from === target || !event.dataTransfer.types.includes('application/x-aux-queued-message')) return;
    event.preventDefault();
    if (event.type === 'drop') {
      setQueueDrag(undefined);
      void chat.moveQueued(queueDrag.from, target);
    } else {
      event.dataTransfer.dropEffect = 'move';
      if (queueDrag.over !== target) setQueueDrag({...queueDrag, over: target});
    }
  };

  const isIncognito = session ? session.incognito === true : attach.incognito?.isOn === true;
  const workspacePaths = useCallback((query: string) => chat.workspacePaths(query), [chat, projectId]);
  const pullRequests = useCallback((query: string) => chat.pullRequests(query), [chat, projectId]);
  const canUseStash = !waiting && !isDictating && !isStartingDictation && chat.canUseStash();
  const canChangeStash = canUseStash && chat.canChangeStash();
  // `@` context (diffs, commits, symbols, the browser's console and network, MCP resources) and `/` MCP prompts, from the daemon.
  const sessionId = session?.id, daemon = qol.daemon;
  const context = useMemo(() => (daemon && sessionId ? contextMentions({daemon, accountId: qol.accountId, sessionId}) : undefined), [daemon, qol.accountId, sessionId]);
  const listPrompts = useMemo(() => (daemon ? mcpPromptList({daemon, accountId: qol.accountId, sessionId}) : undefined), [daemon, qol.accountId, sessionId]);
  const [askedPrompt, setAskedPrompt] = useState<{prompt: McpPrompt; insert(text: string): void}>();
  const [showsHistory, setShowsHistory] = useState(false);
  const stashPrompt = () => void chat.stashPrompt().catch(error => chat.notify(error instanceof Error && error.message ? error.message : t('Could not save this prompt.')));
  const {open, offered, selected, isMenuOpen, listError, pullRequestState, choose, menuKey, pillItem: resolvePill, fieldTokens, typedCommand, providerInvocations, edited, dismiss} = useSuggestions({
    text: input.text, caret, mentionable, mentions, workspacePaths: session || projectId ? workspacePaths : undefined, pullRequests: session || projectId ? pullRequests : undefined, skills, ...(provider ? {provider} : {}), agentFiles, models, isIncognito, hasParent: !!session?.parentId,
    offersNew: onCommand !== undefined, offersFeedback: true, offersChatCommands: true, offersBtw: Boolean(qol.openSideChat), offersCommand, attachments, context,
    mcpPrompts: listPrompts ? {list: listPrompts, askArguments: (prompt, insert) => setAskedPrompt({prompt, insert})} : undefined,
    actions: {
      typed: text => chat.typed(text), setCaret, attach: attachment => chat.attach(attachment), currentText: () => chat.composer.get().input.text, currentAttachments: () => chat.composer.get().attachments, notify: text => chat.notify(text), run,
      currentCaret: () => {
        if (richHandle.current) return richHandle.current.collapsedCaret();
        const input = field.current;
        return input && input.ownerDocument.activeElement === input && input.selectionStart === input.selectionEnd ? input.selectionStart : undefined;
      },
      insertToken: (token, typedBack) => (rich && richHandle.current ? (richHandle.current.insertToken(token, typedBack), true) : false),
    },
  });
  // The resolver reads only attachments and skills. Keep its identity while the draft text changes.
  const pillItem = useMemo(() => resolvePill, [attachments, skills]);
  const pill = useCallback((token: Token, remove: () => void) => <Pill item={pillItem(token)} onRemove={remove} />, [pillItem]);
  const hasTokensInText = useMemo(
    () => input.text !== '' && fieldTokens.length > 0 && tokenParts(input.text, fieldTokens).some(part => typeof part !== 'string'),
    [input.text, fieldTokens],
  );
  const needsRich = wantsRich || isMiniPopup || hasTokensInText || isMenuOpen;
  useEffect(() => {
    if (!loadRich || rich || !needsRich) return;
    let current = true;
    const load = () => void Promise.all([loadRich(), import('../rich/RichField.tsx')]).then(([module, {RichField: Field}]) => {
      if (current) setRich({module, Field});
    }, () => {});
    if (!isMiniPopup || document.hasFocus()) load();
    else window.addEventListener('focus', load, {once: true});
    return () => {
      current = false;
      window.removeEventListener('focus', load);
    };
  }, [loadRich, rich, needsRich, isMiniPopup]);
  // A coding CLI's suggested next prompt (suggestion.ts): the placeholder of an empty composer after its turn.
  const [, setDismissals] = useState(0);
  const dismissed = (key: string) => (dismissSuggestion(key), setDismissals(count => count + 1));
  const suggestion = !hasDraft && !isRunning && !isStreaming && !waiting && !isMenuOpen && session ? suggestionOf(session.id, idleMessages) : undefined;
  const shownPlaceholder = suggestion?.text ?? placeholder;

  /** The chat's slash commands (menus.ts `SLASH_ACTIONS`): offered where this composer, or the page around it, acts on them. */
  function offersCommand(command: string): boolean {
    const action = SLASH_ACTIONS[command];
    if (action) return pageTakes(action);
    if (command === 'plan' || command === 'model' || command === 'access' || command === 'continue') return true;
    // `/branches` opens the pill row's fork and checkpoint switcher (SessionPills.tsx), there with every chat that exists.
    if (command === 'branches') return session !== undefined && !isMiniPopup;
    // `/terminal` hands a coding tool's session back to that tool in the chat's Terminal tab (the import lane's
    // `aux:continue-in-terminal`): on a chat its CLI runs, on the page that has the Terminal tab, as the chat menu offers it.
    if (command === 'terminal') return session !== undefined && isCodingAgent(session.model?.provider) && pageTakes('terminal');
    if (command === 'agents' || command === 'mcp' || command === 'usage') return qol.openSettings !== undefined;
    // `/init` asks the agent to write the repository's AGENTS.md: where the chat works in one, and its CLI has no `/init`.
    if (command === 'init') return (pageTakes('changes') || pageTakes('worktree')) && !provider?.runtime.commands?.some(each => each.prefix === '/' && each.name === 'init');
    return false;
  }

  function run(command: string, rest: string) {
    if (command === 'branches') {
      chat.typed('');
      return void (session && window.dispatchEvent(new CustomEvent(OPEN_BRANCHES_EVENT, {detail: {chatId: session.id}})));
    }
    const action = SLASH_ACTIONS[command];
    if (action) {
      chat.typed('');
      runChatAction({action, chatId: session?.id, ...(action === 'export' ? {format: rest.trim().toLowerCase() === 'json' ? 'json' as const : 'markdown' as const} : {})});
      return;
    }
    if (command === 'plan' || command === 'model' || command === 'access' || command === 'agents' || command === 'mcp' || command === 'usage' || command === 'terminal' || command === 'continue') {
      chat.typed('');
      if (command === 'plan') {
        if (!rest) return void chat.setPlan(!isPlanning);
        return void chat.setPlan(true).then(isOn => (isOn ? (chat.typed(rest), void chat.send(false)) : undefined));
      }
      if (command === 'model' || command === 'access') return ask(command);
      if (command === 'agents') return qol.openSettings?.('plugins/agents');
      if (command === 'mcp') return qol.openSettings?.('plugins/mcps');
      if (command === 'usage') return qol.openSettings?.('model?view=usage');
      if (command === 'terminal') return void (session && window.dispatchEvent(new CustomEvent('aux:continue-in-terminal', {detail: {chatId: session.id}})));
      // `/continue <folder or tool>`: a path is a folder; anything else names the tool whose session goes on in Aux.
      const named = rest.trim();
      return void window.dispatchEvent(new CustomEvent('aux:continue-in-aux', {detail: /^[~/]/.test(named) ? {folder: named} : named ? {tool: named} : {}}));
    }
    if (command === 'init') {
      chat.typed(rest ? `${INIT_PROMPT}\n\n${rest}` : INIT_PROMPT);
      return void chat.send(false);
    }
    const custom = command.startsWith('custom:') ? agentFiles.commands.find(each => each.enabled && !each.overriddenBy && `custom:${each.name}` === command) : undefined;
    if (custom) return void chat.runCustomCommand(custom, rest);
    if (command === 'btw') {
      chat.typed('');
      qol.openSideChat?.({question: rest, autoSend: Boolean(rest.trim())});
      return;
    }
    if (command === 'clear' || command === 'compact') return void chat.runCommand(command, rest);
    if (command === 'goal') return void chat.runGoal(rest);
    if (command === 'moa') return void chat.runMoa(rest);
    if (command === 'swarm') return void chat.runSwarm(rest);
    if (command === 'feedback') return void chat.runFeedback(rest);
    chat.typed('');
    onCommand?.('new', rest);
  }

  /** Files from the chooser, a paste or a drop: each is attached with its bytes, or refused. `notice`: what the drop itself
   * could not give (a folder's path). */
  async function attachFiles(files: readonly File[], notice = '') {
    const read = await chat.whileReading(attachedFiles(files), files);
    setFileNotice(read.notice || notice);
  }
  const attachFilesRef = useRef(attachFiles);
  attachFilesRef.current = attachFiles;

  const [reproState, setReproState] = useState<{
    pageTitle: string;
    startedAt: number;
    stepCount: number;
    lastKeys?: readonly import('../../../kit/shortcut.ts').Key[];
    isStopping: boolean;
  }>();
  const [reproClip, setReproClip] = useState<import('../../repro/repro-compositor.ts').CompletedReproClip>();
  const activeReproRef = useRef<import('../../repro/ReproRecorder.tsx').ActiveTabRecording | undefined>(undefined);
  const reproStartingRef = useRef(false);
  const reproCancelledRef = useRef(false);
  const reproStoppingRef = useRef(false);
  const canRecordClip = !isMiniPopup && typeof navigator !== 'undefined' && typeof navigator.mediaDevices !== 'undefined';

  const stopReproRecording = useCallback(async () => {
    const active = activeReproRef.current;
    if (!active || reproStoppingRef.current) return;
    reproStoppingRef.current = true;
    setReproState(prev => prev ? {...prev, isStopping: true} : prev);
    try {
      const completed = await active.stop();
      activeReproRef.current = undefined;
      activeComposerRepro = false;
      setReproState(undefined);
      setReproClip(completed);
      await attachFilesRef.current([completed.file, completed.summaryFile]);
    } catch (failure) {
      activeReproRef.current = undefined;
      activeComposerRepro = false;
      setReproState(undefined);
      setFileNotice(failure instanceof Error ? failure.message : t('Could not finish recording clip.'));
    } finally {
      reproStoppingRef.current = false;
    }
  }, []);

  const cancelReproRecording = useCallback(() => {
    const active = activeReproRef.current;
    reproCancelledRef.current = true;
    activeReproRef.current = undefined;
    if (active || reproStartingRef.current) activeComposerRepro = false;
    reproStoppingRef.current = false;
    setReproState(undefined);
    active?.cancel();
  }, []);

  const startReproRecording = useCallback(async (tabId?: number) => {
    if (!canRecordClip || activeReproRef.current || reproStartingRef.current || activeComposerRepro) return;
    reproStartingRef.current = true;
    reproCancelledRef.current = false;
    activeComposerRepro = true;
    setFileNotice('');
    try {
      const {startTabReproCapture} = await import('../../repro/ReproRecorder.tsx');
      const recording = await startTabReproCapture({
        ...(tabId !== undefined ? {tabId} : {}),
        onStep(steps, lastKeys) {
          setReproState(prev => prev ? {...prev, stepCount: steps.length, ...(lastKeys ? {lastKeys} : {})} : prev);
        },
        onEnded() {
          void stopReproRecording();
        },
      });
      if (reproCancelledRef.current) {
        recording.cancel();
        activeComposerRepro = false;
        return;
      }
      activeReproRef.current = recording;
      setReproClip(undefined);
      setReproState({pageTitle: recording.pageTitle, startedAt: recording.startedAt, stepCount: 0, isStopping: false});
    } catch (failure) {
      activeComposerRepro = false;
      setFileNotice(failure instanceof Error ? failure.message : t('Could not start recording clip.'));
    } finally {
      reproStartingRef.current = false;
    }
  }, [canRecordClip, stopReproRecording]);

  useEffect(() => () => {
    reproCancelledRef.current = true;
    if (activeReproRef.current || reproStartingRef.current) activeComposerRepro = false;
    activeReproRef.current?.cancel();
    activeReproRef.current = undefined;
  }, []);

  // Honor `Record clip` launched from the page's right-click Capture menu into this composer.
  useEffect(() => {
    if (!canRecordClip) return;
    const ext = (globalThis as {
      chrome?: {
        storage?: {session?: {get(key: string): Promise<Record<string, unknown>>; remove(key: string): Promise<void>}};
        runtime?: {onMessage?: {addListener(fn: (msg: unknown) => void): void; removeListener(fn: (msg: unknown) => void): void}};
      };
    }).chrome;
    const canClaimPending = () =>
      (typeof document === 'undefined' || document.visibilityState !== 'hidden')
      && !activeReproRef.current
      && !reproStartingRef.current
      && !activeComposerRepro;
    const consumePending = async () => {
      if (!canClaimPending()) return;
      const stored = await ext?.storage?.session?.get?.('aux.repro.pending').catch(() => undefined);
      const pending = stored?.['aux.repro.pending'] as {tabId?: number; at?: number} | undefined;
      if (!pending || typeof pending.tabId !== 'number' || (typeof pending.at === 'number' && Date.now() - pending.at > 15_000)) return;
      if (!canClaimPending()) return;
      await ext?.storage?.session?.remove?.('aux.repro.pending').catch(() => {});
      void startReproRecording(pending.tabId);
    };
    void consumePending();
    const onMsg = (raw: unknown) => {
      const msg = (raw ?? {}) as {type?: string; tabId?: number};
      if (msg.type === 'aux-repro:pending' && typeof msg.tabId === 'number' && canClaimPending()) {
        void ext?.storage?.session?.remove?.('aux.repro.pending').catch(() => {});
        void startReproRecording(msg.tabId);
      }
    };
    ext?.runtime?.onMessage?.addListener?.(onMsg);
    return () => ext?.runtime?.onMessage?.removeListener?.(onMsg);
  }, [canRecordClip, startReproRecording]);
  // The whole chat takes dropped files (5): the nearest element marked `data-chat-drop-zone`, else the card, while the
  // composer is in its ordinary input state. While files are dragged over it the card says where they go. Files dropped
  // while it is not (a question waiting, a queued message being edited, dictation) are refused, never left to the browser,
  // which would open the file in place of the chat.
  const [isDraggingFiles, setDraggingFiles] = useState(false);
  const takesDrops = useRef(false);
  takesDrops.current = !waiting && !input.editing && !isDictating;
  const dropped = useRef((_transfer: DataTransfer) => {});
  dropped.current = transfer => {
    const {files, folders, hasFolder} = droppedFiles(transfer);
    // A folder dropped on a new chat is where it works; on an open chat, and any after the first, context.
    const [workHere, ...others] = canWorkIn ? folders : [];
    if (workHere) void chat.workIn(workHere.path);
    for (const folder of workHere ? others : folders) {
      void chat.attach({id: crypto.randomUUID(), type: 'directory', name: folder.name, path: folder.path});
    }
    if (files.length || hasFolder) {
      void attachFiles(files, hasFolder ? FOLDER_DROP_NOTICE : '');
    }
  };
  useEffect(() => {
    const zone = card.current?.closest<HTMLElement>('[data-chat-drop-zone]') ?? card.current;
    if (!zone) return;
    const carriesFiles = (event: globalThis.DragEvent) =>
      event.dataTransfer?.types.includes('Files') === true || event.dataTransfer?.types.includes('text/uri-list') === true;
    const clear = () => setDraggingFiles(false);
    const listeners: [keyof HTMLElementEventMap, (event: globalThis.DragEvent) => void][] = [
      ['dragenter', event => carriesFiles(event) && (event.preventDefault(), takesDrops.current && setDraggingFiles(true))],
      ['dragover', event => carriesFiles(event) && (event.preventDefault(), (event.dataTransfer!.dropEffect = takesDrops.current ? 'copy' : 'none'))],
      // Leaving for somewhere outside the zone (or out of the window, which names nowhere) ends it.
      ['dragleave', event => carriesFiles(event) && !(event.relatedTarget instanceof Node && zone.contains(event.relatedTarget)) && clear()],
      ['drop', event => carriesFiles(event) && (event.preventDefault(), clear(), takesDrops.current && dropped.current(event.dataTransfer!))],
    ];
    for (const [name, listener] of listeners) zone.addEventListener(name, listener as EventListener);
    window.addEventListener('dragend', clear);
    window.addEventListener('blur', clear);
    return () => {
      for (const [name, listener] of listeners) zone.removeEventListener(name, listener as EventListener);
      window.removeEventListener('dragend', clear);
      window.removeEventListener('blur', clear);
    };
  }, []);
  const consumeInlinePaste = () => {
    const allowed = Date.now() <= forceInlinePasteUntil.current;
    forceInlinePasteUntil.current = 0;
    return allowed;
  };
  function onPaste(event: ClipboardEvent<HTMLTextAreaElement>) {
    const files = [...event.clipboardData.files];
    const text = event.clipboardData.getData('text/plain');
    if (files.length) {
      event.preventDefault();
      return void attachFiles(files);
    }
    // Plain text >= 32 KiB auto-converts to a clean text-file attachment chip unless pasted with ⌘⇧V.
    if (consumeInlinePaste() || !isLongPastedText(text)) return;
    event.preventDefault();
    void chat.attach(pastedText(text, crypto.randomUUID(), textAsBase64));
  }

  function dictatedDraft(heard: string) {
    const draft = chat.composer.get().input.text;
    const at = caretRef.current;
    const before = draft.slice(0, at);
    return before + (before && !/\s$/.test(before) ? ' ' : '') + heard + draft.slice(at);
  }

  function submit(isCommandReturn: boolean, overrideText?: string) {
    const text = overrideText ?? input.text;
    setFileNotice('');
    setReproClip(undefined);
    historyAttachmentIds.current = [];
    if (input.editing) return void chat.saveQueuedEdit();
    const typed = typedCommand();
    if (typed) return run(typed.command, typed.rest);
    const commands = providerInvocations();
    if (activatesSkill(text, skills, 'swarm') && !commands.some(choice => choice.prefix === '$' && choice.name === 'swarm')) return void chat.runSwarm(textWithoutSkill(text, 'swarm'));
    void preloadMarkdown();
    const jumpAfter = isCommandReturn && !isRunning && Boolean(qol.jumpToNextChat);
    const pending = commands.length ? chat.sendProviderInput(isCommandReturn, commands) : chat.send(isCommandReturn);
    // ⌃R finds what was sent here again, from any chat on this device; an incognito chat's prompts are not kept.
    void pending.then(sent => {
      const sentTo = chat.session.get();
      if (sent === true) rememberPrompt({text, at: Date.now(), isIncognito, ...(sentTo ? {sessionId: sentTo.id, ...(sentTo.title ? {sessionTitle: sentTo.title} : {})} : {})});
    });
    if (jumpAfter) {
      void pending.then(sent => {
        if (sent === true && !chat.composer.get().asksAboutQueue) qol.jumpToNextChat?.();
      });
    }
  }

  const submitRef = useRef(submit);
  submitRef.current = submit;

  /** The composer's keys, from the plain field or the rich one: true when one was handled. */
  function onKeyDown(event: KeyPress): boolean | void {
    const {isComposing} = event;
    if (isComposing) return;
    // ⌃R searches the prompts sent before, in every chat, as a shell's reverse search does.
    if (event.ctrlKey && !event.metaKey && !event.altKey && event.key.toLowerCase() === 'r') {
      event.preventDefault();
      event.stopPropagation();
      setShowsHistory(true);
      return true;
    }
    // ⌘/ opens the keyboard shortcut cheat-sheet modal.
    if (event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey && event.key === '/') {
      event.preventDefault();
      event.stopPropagation();
      if (qol.openShortcuts) qol.openShortcuts();
      else setShowsShortcuts(true);
      return true;
    }
    // ⌘⇧V marks the immediately following paste as inline (bypassing >=32 KiB file chip conversion).
    if (event.metaKey && event.shiftKey && !event.ctrlKey && !event.altKey && event.key.toLowerCase() === 'v') {
      forceInlinePasteUntil.current = Date.now() + 400;
      return;
    }
    if (!event.shiftKey && !event.altKey && !event.ctrlKey && event.metaKey && event.key.toLowerCase() === 's' && canChangeStash) {
      event.preventDefault();
      event.stopPropagation();
      if (chat.hasStashableDraft()) stashPrompt();
      else setShowsSavedPrompts(true);
      return true;
    }
    if (suggestion && !event.shiftKey && !event.altKey && !event.metaKey && !event.ctrlKey && (event.key === 'Tab' || event.key === 'Escape')) {
      event.preventDefault();
      event.stopPropagation();
      if (event.key === 'Tab') chat.typed(suggestion.text);
      else dismissed(suggestion.key);
      return true;
    }
    if (menuKey(event)) return;
    // A coding shortcut (keymap.ts): ⇧Tab is plan mode's here, with no list open; one with Command, Ctrl or Alt is left to
    // the page's (use-coding-keys.ts), so ⌥⌘↩ approves rather than sends.
    const coding = event.code ? actionFor(keymap, {...event, code: event.code, repeat: event.repeat ?? false}) : undefined;
    if (coding && (event.metaKey || event.ctrlKey || event.altKey)) return;
    if (coding === 'plan-mode' && !isMenuOpen) {
      event.preventDefault();
      event.stopPropagation();
      void chat.setPlan(!isPlanning);
      return true;
    }
    // Esc with nothing typed and nothing else to close takes back a message the agent hasn't answered yet.
    if (event.key === 'Escape' && !event.shiftKey && !event.altKey && !event.metaKey && !event.ctrlKey && !hasDraft && !isMenuOpen && pageTakes('take-back')) {
      if (!runChatAction({action: 'take-back', chatId: session?.id})) return;
      event.preventDefault();
      event.stopPropagation();
      return true;
    }
    if (input.editing && removesLastBadge({key: event.key, isComposing}, input.text, 1)) return void chat.cancelQueuedEdit();
    if ((event.key === 'ArrowUp' || event.key === 'ArrowDown') && !event.shiftKey && !event.altKey && !event.metaKey && !event.ctrlKey && !input.editing) {
      // Prompt history (13): recalls earlier sent prompts with their mention attachments intact.
      const sent = chat.transcript.get().rows.flatMap(row =>
        row.type === 'user-message' && row.steering === undefined && (row.text || row.attachments.length)
          ? [{text: row.text, attachments: row.attachments}]
          : [],
      );
      const fresh = richHistoryOf(sent);
      const walked = history.current && history.current.entries.length === fresh.entries.length ? history.current : fresh;
      const next = recalledEntry(walked, event.key === 'ArrowUp' ? 'older' : 'newer', {
        text: input.text,
        attachments,
        isCaretOnFirstLine: !input.text.slice(0, caret).includes('\n'),
      });
      if (!next) return;
      event.preventDefault();
      history.current = next.history;
      for (const id of historyAttachmentIds.current) chat.detach(id);
      const added: string[] = [];
      for (const attachment of next.attachments) {
        if (!chat.composer.get().attachments.some(existing => existing.id === attachment.id)) {
          added.push(attachment.id);
          void chat.attach(attachment);
        }
      }
      historyAttachmentIds.current = next.history.at === undefined ? [] : added;
      return void chat.typed(next.text);
    }
    if (event.key !== 'Enter') return;
    // The `#` list's loading and why-none lines don't take Return: `#5` at the end of a message still sends.
    const intent = returnIntent({shiftKey: event.shiftKey, isComposing, isMenuOpen: isMenuOpen && (offered.length > 0 || !pullRequestState), canSend: input.editing ? input.text.trim() !== '' : chat.canSend() || typedCommand() !== undefined});
    if (intent === 'new-line') return;
    event.preventDefault();
    if (intent === 'choose-from-menu') choose(offered[selected]!);
    else if (intent === 'submit') submit(event.metaKey);
    return true;
  }

  const words = runningSendWords(whileRunning, model?.steering);
  // What Return does, with its keys; while idle on a page supporting jump-next, also show ⌘Return.
  const sendTip = input.editing ? t('Save') : isRunning ? (
    <>
      {words.return}<Keycaps keys={chordKeys('Enter')} hasTip={false} />
      {words.commandReturn ? <><br />{words.commandReturn}<Keycaps keys={chordKeys('Command+Enter')} hasTip={false} /></> : null}
    </>
  ) : qol.jumpToNextChat ? (
    <>
      {t('Send')}<Keycaps keys={chordKeys('Enter')} hasTip={false} />
      <br />{t('Send & next')}<Keycaps keys={chordKeys('Command+Enter')} hasTip={false} />
    </>
  ) : <>{t('Send')}<Keycaps keys={chordKeys('Enter')} hasTip={false} /></>;

  async function selectScreen() {
    onFilePickerChange?.(true);
    try {
      const picked = await screenApi()?.captureScreen?.();
      if (!picked) return;
      await Promise.all((await screenAttachments(picked)).map(file => chat.attach(file)));
    } catch (failure) {
      chat.notify(failure instanceof Error ? failure.message : String(failure));
    } finally {
      if (isMiniPopup) void screenApi()?.finishScreenSelection?.().catch(error => chat.notify(String(error)));
      onFilePickerChange?.(false);
    }
  }
  const promptChoices: NonNullable<AttachChoices['prompts']> = {...(canChangeStash && chat.hasStashableDraft() ? {save: stashPrompt} : {}), show: () => setShowsSavedPrompts(true), history: () => setShowsHistory(true)};
  const focusField = () => requestAnimationFrame(() => (richHandle.current ?? field.current)?.focus());
  const lead = (
    <PlusMenu
      choices={{
        ...attach,
        ...(screenApi()?.captureScreen ? {selectScreen: () => void selectScreen()} : {}),
        ...(canRecordClip && !reproState ? {recordClip: () => void startReproRecording()} : {}),
        ...(canUseStash ? {prompts: promptChoices} : {}),
        ...(mcpChoices ? {mcp: mcpChoices} : {}), // Per-chat MCP servers
      }}
      isStreaming={isStreaming}
      // A new chat chooses its Project here; an open chat keeps the one it has.
      project={(projects?.length || projectPicker) && !session && !attach.incognito?.isOn ? {projects: projects ?? [], current: choices.projectId, onChoose: chat.setProject, ...(projectPicker ? {picker: {...projectPicker, onChosen: () => (richHandle.current ?? field.current)?.focus()}} : {})} : undefined}
      working={canWorkIn && choices.folder && choices.projectId ? {name: choices.folder.projectName, folder: folderLabel(choices.folder), path: choices.folder.path} : undefined}
      workIn={canWorkIn ? (path: string) => void chat.workIn(path) : undefined}
      onFiles={files => void attachFiles(files)}
      {...(onFilePickerChange ? {onFilePickerChange} : {})}
      onFolder={path => void chat.attach({id: crypto.randomUUID(), type: 'directory', name: path.replace(/\/+$/, '').split('/').at(-1) ?? path, path: path.replace(/\/+$/, '')})}
    />
  );
  const stop: ComposerAction = {kind: 'stop', busy: isBusyStopping, stop: () => void chat.stop()};
  const sending = sender.phase === 'sending';
  const primary: ComposerAction | undefined = showsStop ? stop : hasDraft || !canDictate || sending ? {
    kind: 'send',
    label: input.editing ? t('Save') : t('Send'),
    tip: sendTip,
    disabled: input.editing ? !input.text.trim() : !chat.canSend() && !typedCommand(),
    busy: sending,
  } : undefined;
  const trailing = (
    <>
      {canDictate ? (
        <DictateButton
          isFilled={!primary}
          isDisabled={isDictating}
          isBusy={isStartingDictation}
          mode={dictationPrefs.mode}
          onStart={() => void startDictation()}
          onHoldRelease={handleDictationHoldRelease}
        />
      ) : null}
      {primary && <PrimaryButton action={primary} />}
    </>
  );
  const start = (
    <>
      <AccessMenu access={access} {...planSwitch} isCompact={isCompact || isMiniPopup} opened={asked.access} onChange={next => void chat.setAccess(next.mode, next.finalConfirm)} />
      {newStart?.git ? <WorkspaceMenu workspace={newStart.workspace} isMaking={newStart.workspace === 'worktree' && composer.sender.phase === 'sending'} isCompact={isCompact || isMiniPopup} onChange={chat.setWorkspace} /> : null}
      {footerExtras}
    </>
  );
  const end = (
    <>
      <AgentMenu files={agentFiles} agents={agents} current={currentAgent} isCompact={isCompact} onChoose={name => void chat.setAgent(name)} />
      <ModelMenu available={models} current={currentModel} providerSettings={providerRuntime?.settings} needsImages={hasPictures} opened={asked.model}
        {...(providerRuntime?.options.length ? {providerOptions: providerRuntime.options, onProviderOption: (optionId: string, value: string) => chat.setProviderThreadOption(providerRuntime.generation, optionId, value)} : {})}
        {...(chat.offersCompare() ? {compare: {chosen: choices.compare, onChange: chat.setCompare, note: choices.projectId && access.mode !== 'read-only' ? t('Each model gets its own branch in a git Project; elsewhere they plan.') : undefined}} : {})}
        runtimeOptions={runtimeOptions} onRuntimeOptions={patch => void chat.setRuntimeOptions(patch)}
        onChoose={chooseModel} onEffort={model => void chat.setModel(model)} {...(onModelSettings ? {onSettings: onModelSettings} : {})} />
      {footerEnd}
    </>
  );
  const surface = useContext(MenuSurfaceContext);
  const suggestions = <SuggestionList open={open} offered={offered} selected={selected} listError={listError} pullRequestState={pullRequestState} onChoose={choose} />;
  return (
    <form
      className="composer"
      data-chat-input-form
      onSubmit={event => {
        event.preventDefault();
        submit(false);
      }}
    >
      {showsSavedPrompts && canUseStash ? (
        <Suspense fallback={null}>
          <SavedPrompts key={session?.id ?? projectId ?? 'new'} chat={chat} canRestore={canChangeStash && !chat.hasStashableDraft()} onClose={() => setShowsSavedPrompts(false)}
            onRestore={() => { setShowsSavedPrompts(false); requestAnimationFrame(() => (richHandle.current ?? field.current)?.focus()); }} />
        </Suspense>
      ) : null}
      {showsHistory ? (
        <Suspense fallback={null}>
          <PromptHistoryDialog chat={chat} hasDraft={input.text.trim() !== ''} onClose={() => (setShowsHistory(false), focusField())}
            onChoose={text => {
              const draft = chat.composer.get().input.text;
              const next = draft.trim() ? `${draft.replace(/\s+$/, '')}\n${text}` : text;
              setShowsHistory(false);
              chat.typed(next);
              setCaret(next.length);
              focusField();
            }} />
        </Suspense>
      ) : null}
      {askedPrompt ? (
        <Suspense fallback={null}>
          <McpPromptArgsDialog prompt={askedPrompt.prompt} onClose={() => (setAskedPrompt(undefined), focusField())} onInsert={askedPrompt.insert} />
        </Suspense>
      ) : null}
      {modelNotice && <p className="composer-note" role="status">{modelNotice}</p>}
      {reproState ? (
        <Suspense fallback={null}>
          <ReproRecordingBar
            pageTitle={reproState.pageTitle}
            startedAt={reproState.startedAt}
            stepCount={reproState.stepCount}
            lastKeys={reproState.lastKeys}
            isStopping={reproState.isStopping}
            onStop={() => void stopReproRecording()}
            onCancel={cancelReproRecording}
          />
        </Suspense>
      ) : null}
      {reproClip && !reproState ? (
        <Suspense fallback={null}>
          <ReproSummaryCard clip={reproClip} onDismiss={() => setReproClip(undefined)} />
        </Suspense>
      ) : null}
      {input.editing ? <p className="composer-note">{t('Your message draft is saved and will return when this closes.')}</p> : null}

      {queue.length ? (
        <div className="composer-queue composer-queue--pending">
          {session?.status === 'interrupted' ? (
            <p className="composer-queue__paused">
              {t('Queue paused because you interrupted')}
              <button type="button" className="kit-button kit-button--outline kit-button--xs kit-button--pill" disabled={!canQueueAct} onClick={() => void chat.resumeQueue()}>
                {t('Resume')}
              </button>
            </p>
          ) : null}
          <ol className="composer-queue__list" aria-label={t('Queued messages')}>
            {queue.map((message, index) => {
              const dragging = canQueueAct && queueDrag?.from === message.timestamp;
              const over = canQueueAct && queueDrag?.over === message.timestamp;
              return (
                <li
                  key={message.timestamp}
                  className="composer-queue__row"
                  data-dragging={dragging || undefined}
                  data-drop={over && queueDragIndex >= 0 ? (queueDragIndex < index ? 'after' : 'before') : undefined}
                  tabIndex={0}
                  aria-keyshortcuts="Alt+ArrowUp Alt+ArrowDown"
                  onDragOver={event => moveQueued(event, message.timestamp)}
                  onDragLeave={event => {
                    if (over && !(event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget))) {
                      setQueueDrag(current => current?.over === message.timestamp ? {from: current.from} : current);
                    }
                  }}
                  onDrop={event => moveQueued(event, message.timestamp)}
                  onKeyDown={event => {
                    // Reordering from the keyboard: Option with an arrow moves the row.
                    if (!event.altKey || !canQueueAct || (event.key !== 'ArrowUp' && event.key !== 'ArrowDown')) return;
                    const target = queue[index + (event.key === 'ArrowUp' ? -1 : 1)];
                    if (!target) return;
                    event.preventDefault();
                    void chat.moveQueued(message.timestamp, target.timestamp);
                  }}
                >
                  <div className="composer-queue__message">
                    {queue.length > 1 ? (
                      <span className="composer-queue__handle" draggable={canQueueAct} title={canQueueAct ? t('Drag to reorder') : undefined} aria-hidden
                        onDragStart={event => {
                          event.dataTransfer.effectAllowed = 'move';
                          event.dataTransfer.setData('application/x-aux-queued-message', String(message.timestamp));
                          const row = event.currentTarget.closest('li');
                          if (row) event.dataTransfer.setDragImage(row, 12, row.offsetHeight / 2);
                          setQueueDrag({from: message.timestamp});
                        }} onDragEnd={() => setQueueDrag(undefined)}>
                        <GripVertical size={16} strokeWidth={1.75} />
                      </span>
                    ) : null}
                    <span className="composer-queue__text" title={message.text} dir="auto">{message.text}</span>
                  </div>
                  <div className="composer-queue__actions">
                    <button type="button" className="kit-button kit-button--secondary kit-button--xs" title={t('Send at the next opportunity instead of waiting in the queue')} disabled={!canQueueAct} onClick={() => void chat.sendQueuedNow(message.timestamp)}>
                      {t('Send now')}
                    </button>
                    <button type="button" className="kit-button kit-button--ghost kit-button--icon-xs kit-button--pill" aria-label={t('Edit')} disabled={!canQueueAct} onClick={() => (chat.editQueued(message), (richHandle.current ?? field.current)?.focus())}>
                      <PencilLine size={14} strokeWidth={1.75} aria-hidden />
                    </button>
                    <button type="button" className="kit-button kit-button--ghost kit-button--icon-xs kit-button--pill" aria-label={t('Remove')} disabled={!canQueueAct} onClick={() => void chat.removeQueued(message.timestamp)}>
                      <X size={14} strokeWidth={1.75} aria-hidden />
                    </button>
                  </div>
                </li>
              );
            })}
          </ol>
        </div>
      ) : null}

      <GoalLine chat={chat} />
      {isMiniPopup && hasNoModel(models) ? <p className="composer-notice" role="status">{noModelPointer()}</p> : null}
      <div className="composer-notices">
        {fileNotice && <ComposerNotice message={fileNotice} onDismiss={() => setFileNotice('')} />}
        {openFailure && <ComposerNotice message={openFailure.text} onRetry={openFailure.retry} />}
        {worktreeFailure && !session ? <ComposerNotice message={worktreeFailure} onRetry={() => void chat.send(false)} onDismiss={chat.dismissWorktreeFailure} /> : null}
        {composer.notice && <ComposerNotice message={composer.notice} onDismiss={chat.dismissNotice} />}
      </div>
      <div ref={card} className="composer-card" data-agent-session-ui="chat" onPointerDown={requestRich}>
        {isDraggingFiles && takesDrops.current ? (
          <div className="composer-drop" role="status">
            {canWorkIn ? <FolderInput size={16} strokeWidth={1.75} aria-hidden /> : <Paperclip size={16} strokeWidth={1.75} aria-hidden />}
            {canWorkIn ? t('Drop files to attach, or a folder to work in it') : t('Drop files or folders anywhere in this chat to attach')}
          </div>
        ) : null}
        {chips.length || composer.readingFiles.length ? (
          <ul className="composer-attachments">
            {chips.map(attachment => (
              <li key={attachment.id}>
                {attachment.type === 'selection' && attachment.sourceKind === 'chat' ? (
                  <QuoteChip
                    attachment={attachment}
                    {...(typeof attachment.turnKey === 'string' && qol.jumpToTurn ? {onJump: () => qol.jumpToTurn!(attachment.turnKey as string, typeof attachment.text === 'string' ? attachment.text : undefined)} : {})}
                    onSaveNote={note => {
                      chat.detach(attachment.id);
                      void chat.attach({...attachment, note});
                    }}
                    onRemove={() => chat.detach(attachment.id)}
                  />
                ) : (
                  <AttachmentChip
                    attachment={attachment}
                    isUploading={composer.uploading.includes(attachment.id)}
                    failure={composer.uploadFailures.get(attachment.id)}
                    onRetry={() => void chat.retryUpload(attachment.id)}
                    retryWillSend={chat.retryWillSend()}
                    onRemove={() => {
                      const context = evidence.find(item => item.id === screenEvidenceId(attachment.id));
                      if (context) chat.detach(context.id);
                      chat.detach(attachment.id);
                    }}
                    onReplace={next => void chat.attach(next)}
                  />
                )}
              </li>
            ))}
            {composer.readingFiles.map(({id, name}) => <li key={id}><ReadingFileChip name={name} /></li>)}
          </ul>
        ) : null}

        {surface ? surface({isOpen: isMenuOpen, trigger: card.current, width: 360, maxHeight: 240, takesFocus: false, onClose: dismiss, children: suggestions}) : isMenuOpen ? suggestions : null}

        {waiting ? (
          <div className="composer-waiting">
            <Suspense fallback={null}>
              <SuspensionCard chat={chat} waiting={waiting} isAnswering={composer.answering} />
            </Suspense>
            <PrimaryButton action={stop} />
          </div>
        ) : (
          <div className="composer-row">
            {lead}
            {attach.incognito?.isOn ? (
              <span className="composer-badge composer-badge--incognito">
                <Ghost size={14} strokeWidth={1.75} aria-hidden />
                {t('Incognito')}
                {attach.incognito.canChange ? (
                  <button type="button" className="kit-button kit-button--ghost kit-button--icon-xs kit-button--pill" aria-label={t('Turn off incognito mode')} disabled={isStreaming} onClick={() => attach.incognito!.onChange(false)}>
                    <X size={12} strokeWidth={1.75} aria-hidden />
                  </button>
                ) : null}
              </span>
            ) : null}
            {input.editing ? (
              <span className="composer-badge">
                <PencilLine size={14} strokeWidth={1.75} aria-hidden />
                {t('Edit')}
                <button type="button" className="kit-button kit-button--ghost kit-button--icon-xs kit-button--pill" aria-label={t('Cancel edit')} onClick={chat.cancelQueuedEdit}>
                  <X size={12} strokeWidth={1.75} aria-hidden />
                </button>
              </span>
            ) : null}
            <div className="composer-row__text">
            {rich ? (
              <rich.Field
                module={rich.module}
                handle={richHandle}
                text={input.text}
                placeholder={shownPlaceholder}
                label={placeholder}
                longTextFrom={PASTED_TEXT_FROM}
                onKey={event => {
                  void onKeyDown(event);
                  return event.defaultPrevented;
                }}
                onChange={(text, at) => (typed(text, at), edited())}
                onCaret={setCaret}
                onFiles={files => void attachFiles(files)}
                onLongText={text => void chat.attach(pastedText(text, crypto.randomUUID(), textAsBase64))}
                shouldPasteInline={consumeInlinePaste}
                tokens={fieldTokens}
                pill={pill}
                copied={references.copied}
                pasted={references.pasted}
              />
            ) : (
              <textarea
                ref={field}
                className="composer-field"
                rows={1}
                placeholder={shownPlaceholder}
                aria-label={placeholder}
                aria-expanded={isMenuOpen}
                value={input.text}
                onFocus={() => {
                  hadFieldFocus.current = true;
                  if (!isAutoFocusing.current) requestRich();
                }}
                onBlur={event => {
                  if (event.relatedTarget) hadFieldFocus.current = false;
                }}
                onChange={event => {
                  caretRef.current = event.target.selectionStart;
                  typed(event.target.value, event.target.selectionStart);
                  edited();
                  requestRich();
                }}
                onSelect={event => {
                  caretRef.current = event.currentTarget.selectionStart;
                  setCaret(event.currentTarget.selectionStart);
                }}
                onKeyDown={event => {
                  requestRich();
                  void onKeyDown({key: event.key, code: event.code, repeat: event.repeat, shiftKey: event.shiftKey, altKey: event.altKey, metaKey: event.metaKey, ctrlKey: event.ctrlKey, isComposing: event.nativeEvent.isComposing, preventDefault: () => event.preventDefault(), stopPropagation: () => event.stopPropagation()});
                }}
                onPaste={event => {
                  requestRich();
                  onPaste(event);
                }}
              />
            )}
            {isDictating && activeDictationApi ? (
              <DictationView
                api={activeDictationApi}
                prefs={dictationPrefs}
                engineLabel={dictationEngineLabel}
                onOpenVoiceSettings={() => qol.openSettings?.('voice?focusField=dictation')}
                stopSignal={dictationStopSignal}
                stopImmediately={dictationStopOnMount}
                onPrefsChange={updateDictationPrefs}
                onText={heard => chat.typed(dictatedDraft(heard))}
                onSendText={heard => {
                  const joined = dictatedDraft(heard);
                  // Commit the joined draft so the suggestion hook parses slash commands from the dictated text.
                  flushSync(() => chat.typed(joined));
                  queueMicrotask(() => submitRef.current(false, joined));
                }}
                onFailure={notice => chat.notify(notice)}
                onDone={() => ((isDictatingRef.current = false), setDictating(false), setDictationStopOnMount(false), setActiveDictationApi(undefined), richHandle.current?.focus(), field.current?.focus())}
              />
            ) : null}
            </div>
            {trailing}
          </div>
        )}
      </div>

      <ControlsBelow start={start} end={end} />

      <Confirm isDestructive={false} question={connectionChange ? {
        title: t('Switch provider connection?'),
        description: t('Your next message can send earlier messages from this chat to {1}.', modelOf(models, connectionChange.model)?.providerName ?? providerName(connectionChange.model.provider)),
        action: t('Switch connection'),
      } : undefined} onAnswer={confirmed => {
        if (confirmed && connectionChange) void chat.setModel(connectionChange.model, connectionChange.from);
        setConnectionChange(undefined);
      }} />
      {composer.asksAboutQueue ? (
        <Dialog
          title={t('Send message?')}
          description={t('You are about to send a message. Do you want to clear the {1} message(s) previously queued?', queue.length)}
          isOpen
          onClose={() => chat.answerQueueQuestion('cancel')}
          footer={
            <>
              <button type="button" className="kit-button kit-button--ghost kit-button--sm" onClick={() => void chat.answerQueueQuestion('cancel')}>
                {t('Cancel')}
              </button>
              <button type="button" className="kit-button kit-button--destructive kit-button--sm" onClick={() => void chat.answerQueueQuestion('clear')}>
                {t('Clear queue')}
              </button>
              <button type="button" className="kit-button kit-button--default kit-button--sm" onClick={() => void chat.answerQueueQuestion('send')}>
                {t('Send message')}
              </button>
            </>
          }
        />
      ) : null}
      {showsShortcuts ? (
        <Suspense fallback={null}>
          <ShortcutSheet isOpen onClose={() => { setShowsShortcuts(false); requestAnimationFrame(() => (richHandle.current ?? field.current)?.focus()); }} />
        </Suspense>
      ) : null}
    </form>
  );
}
