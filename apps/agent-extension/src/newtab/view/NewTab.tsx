import {Folder, FolderInput, Mic, Paperclip, Plus, Zap} from 'lucide-react';
import {ShelfPlaceholder} from '../../widgets/ShelfPlaceholder.tsx';
import {useWarmLibrary} from '../../widgets/use-library.ts';
import {lazy, Suspense, useMemo, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type ComponentType} from 'react';
import type {Binding} from '../../platform/binding.ts';
import {createPortal} from 'react-dom';
import {Toasts} from '../../settings/kit/Kit.tsx';
import {messageOf} from '../../settings/toasts.ts';
import type {EditorHandle} from '../editor.ts';
import type {Omnibox} from '../omnibox/controller.ts';
import {newChatAccess, newChatAccessFields, NOT_CHOSEN, rememberAccess, type Access} from '../../chat/composer/access.ts';
import {attachedFiles, carriesPictures, droppedFiles, FOLDER_DROP_NOTICE} from '../../chat/composer/attachments.ts';
import {modelAllowed, modelOf, projectModelChoice, projectModels, type AvailableModel, type ModelChoice, type ProjectModelPolicy} from '../../chat/composer/models.ts';
import {referenceEdits} from '../../chat/composer/view/use-inline-references.ts';
import {chipAttachments, tokenOf} from '../../chat/composer/pills.ts';
import {hasNoModel} from '../../chat/composer/no-model.ts';
import {entriesToSend, leftAfterSend} from '../../chat/composer/send.ts';
import {AccessMenu, ModelMenu, PlusMenu} from '../../chat/composer/view/Menus.tsx';
import {WorkspaceMenu} from '../../chat/composer/view/WorkspaceMenu.tsx';
import {folderLabel, isWorktreeFailure, startFields, startOf, type ProjectStart} from '../../chat/composer/workspace.ts';
import type {WorkingFolder, Workspace} from '../../chat/composer/draft-store.ts';
import {ComposerNotice} from '../../chat/composer/view/ComposerNotice.tsx';
import {ControlsBelow} from '../../chat/composer/view/ControlsBelow.tsx';
import {DictateButton, DictationView} from '../../chat/composer/view/Dictation.tsx';
import {
  browserDictation,
  createConfiguredDictation,
  fetchDictationStatus,
  subscribeSpeechConfigChanged,
} from '../../chat/composer/dictation-api.ts';
import {activeDictationEngineLabel, type DictationStatus} from '../../settings/pages/voice.ts';
import {CHAT_SETTINGS, defaultsOf, type NewChatDefaults} from '../../chat/composer/account-settings.ts';
import {captureMentionedTab, mentionItems, type ListedTab} from '../../chat/composer/mentions.ts';
import type {Attachment, Message} from '../../chat/messages.ts';
import {handOpenedChat} from '../../chat/session/handoff.ts';
import type {Chat, Session} from '../../chat/session/store.ts';
import type {NewChatProps} from '../new-chat.tsx';
import type {AskRichApi, AskRichProps} from './AskRich.tsx';
import {swarmPanelKey, writeStored} from '../../chat/code/stored.ts';
import {goalCommand, type GoalCommand} from '../../chat/composer/goal.ts';
import {isUnreachable, type Daemon} from '../../platform/daemon.ts';
import {AskPanel, SendSlot, Chips, INCOGNITO_EXPLAINER, Nudges, UpdateBanner, useAccount, type Around} from './Around.tsx';
import {Overlay, Results, ScopeChip} from './Results.tsx';
import {t} from '../../strings/t.ts';
import {Chats, ChatsHint, NewChat, NewChatHint, useSections} from './Sections.tsx';
import {useNewTabHints} from '../hints.ts';
import {Welcome, type WelcomeFlag} from './Welcome.tsx';
import {MemberBadge, type BadgeSeen} from './MemberBadge.tsx';
import {WhatsNew, type WhatsNewSeen} from './WhatsNew.tsx';
import {agentLine} from '../page-rules.ts';
import {auxAddress} from '../../platform/pages.ts';

export type NewTabProps = {
  editor: Pick<EditorHandle, 'text' | 'mode' | 'setMode' | 'subscribe' | 'isFocused' | 'selectedTextRange' | 'field' | 'handlers' | 'pending' | 'setText' | 'saveAfterSend' | 'write' | 'attachRich' | 'fromRich' | 'richKey' | 'attachmentsChanged' | 'focusField'>;
  box: Omnibox;
  around: Around;
  isIncognito: boolean;
  /** The page's slots, by id. */
  slot(id: string): Element | null;
  /** Shows the chat a message started. */
  showChat(accountId: number, chatId: string, opening?: 'handed'): void;
  /** Aux mode's editor, lists and commands, which Search mode does not carry. */
  loadAskRich?: () => Promise<{default: ComponentType<AskRichProps>}>;
  /** Aux 101's one-shot flag, left by onboarding. */
  welcome?: WelcomeFlag;
  /** The member badge last shown on this profile (MemberBadge.tsx). */
  badgeSeen?: BadgeSeen;
  /** The build this profile last saw What's new for (WhatsNew.tsx). */
  whatsNewSeen?: WhatsNewSeen;
  /** Fetches the New chat section's new chat (new-chat.tsx), once, when it is about to be wanted. */
  loadNewChat?: () => Promise<ComponentType<NewChatProps>>;
};

/** `/goal`'s request for a chat New Tab has just made: the objective, and the box's attachments as the person's first
 * message, which the goal's first round reads with it. */
export const goalRequest = (accountId: number, sessionId: string, goal: Extract<GoalCommand, {action: 'set'}>, attachments: readonly Attachment[], now: number) =>
  ({accountId, sessionId, ...goal, ...(attachments.length ? {message: entriesToSend(goal.objective, attachments, now)} : {})});

type Project = {id: string; name: string; workspacePath?: string; archivedAt?: string | null; modelPolicy?: ProjectModelPolicy; dictationVocabulary?: readonly string[]};

/** The field's text, its mode and its focus, as the page reads them from the editor. */
function useField(editor: NewTabProps['editor']) {
  const [focus, setFocus] = useState(editor.isFocused);
  useEffect(() => {
    const on = () => setFocus(true);
    const off = () => setFocus(false);
    editor.field.addEventListener('focus', on);
    editor.field.addEventListener('blur', off);
    return () => {
      editor.field.removeEventListener('focus', on);
      editor.field.removeEventListener('blur', off);
    };
  }, [editor]);
  const subscribe = (listener: () => void) => editor.subscribe(listener);
  return {typed: useSyncExternalStore(subscribe, editor.text), mode: useSyncExternalStore(subscribe, editor.mode), isFocused: focus};
}

/** The list, the chip and the overlay: the only parts a keystroke draws. */
function OmniboxParts({editor, box, slot, onDrawn}: Pick<NewTabProps, 'editor' | 'box' | 'slot'> & {onDrawn: Around['onDrawn']}) {
  const {typed, mode, isFocused} = useField(editor);
  if (mode !== 'search') return null;
  const into = (id: string, part: React.ReactNode) => (slot(id) ? createPortal(part, slot(id)!) : null);
  return (
    <>
      {into('nt-results', <Results box={box} typed={typed} isFocused={isFocused} {...(onDrawn ? {onDrawn} : {})} />)}
      {into('nt-scope', <ScopeChip box={box} />)}
      {into('nt-overlay', <Overlay box={box} typed={typed} {...(onDrawn ? {onDrawn} : {})} />)}
    </>
  );
}

/** Aux mode: the row inside the card, under the field, and sending, which creates the chat with the panel's choices and shows it. */
function Ask({editor, box, around, isIncognito, slot, showChat, loadAskRich}: Pick<NewTabProps, 'editor' | 'box' | 'around' | 'isIncognito' | 'slot' | 'showChat' | 'loadAskRich'>) {
  const {typed, mode} = useField(editor);
  // A restored draft keeps the microphone until an edit. Text carried across from Search is a fresh input.
  const [hasEdited, setEdited] = useState(false);
  useEffect(() => {
    return editor.subscribe(what => {
      if (what === 'text' || (what === 'mode' && editor.mode() === 'ask' && editor.text().trim())) setEdited(true);
    });
  }, [editor]);
  const [isSending, setSending] = useState(false);
  const [failure, setFailure] = useState('');
  const [attachments, setAttachments] = useState<Attachment[]>([]);
  const addAttachment = (item: Attachment) => setAttachments(current => current.some(each => each.id === item.id) ? current : [...current, item]);
  const removeAttachment = (id: string) => setAttachments(current => current.filter(each => each.id !== id));
  const [isDropping, setDropping] = useState(false);
  const [chosenAccess, setChosenAccess] = useState<Access>();
  const [chosenModel, setModel] = useState<ModelChoice>();
  // The account's defaults stand until something else is chosen, as in a new chat (chat/composer/account-settings.ts).
  const [defaults, setDefaults] = useState<NewChatDefaults>({});
  const defaultsRef = useRef(defaults);
  defaultsRef.current = defaults;
  // One resolution with every other page that starts a chat (chat/composer/access.ts).
  const chosen = chosenAccess ? {mode: chosenAccess.mode, finalConfirm: chosenAccess.finalConfirm} : NOT_CHOSEN;
  const access = newChatAccess(chosen, defaults.permissionMode, around.storage);
  /** A pick here is a pick in a chat: remembered for new chats while Settings → Agent says to. */
  const setAccess = (next: Access) => {
    setChosenAccess(next);
    const saveMode = async (mode: Access['mode']) => {
      const daemon = await around.loadDaemon();
      return daemon.mutate('settings.set', {accountId: (await daemon.binding()).accountId, key: 'defaultPermissionMode', value: mode});
    };
    void rememberAccess(next, around.storage, saveMode).then(isRemembered => (isRemembered ? setDefaults(current => ({...current, permissionMode: next.mode})) : undefined), error => setFailure(messageOf(error)));
  };
  const hasPictures = carriesPictures(attachments);
  const attached = useRef(attachments);
  attached.current = attachments;
  useEffect(() => {
    const references = referenceEdits();
    let previous = editor.text();
    return editor.subscribe(() => {
      const next = editor.text();
      if (next === previous) return;
      references.edited(previous, next, attached.current, addAttachment, removeAttachment);
      previous = next;
    });
  }, [editor]);
  const [projectId, setProjectId] = useState<string | null>(null);
  const [models, setModels] = useState<AvailableModel[]>();
  const modelsRef = useRef(models);
  modelsRef.current = models;
  const [projects, setProjects] = useState<Project[]>([]);
  const project = isIncognito ? undefined : projects.find(each => each.id === projectId);
  // Where the chat works: a folder within its Project (Work in folder, or a folder dropped on the box),
  // and Local or New worktree, offered when that folder is in git; the Project's own default from `projects.get`.
  const [working, setWorking] = useState<WorkingFolder | null>(null);
  const [workspace, setWorkspace] = useState<Workspace | null>(null);
  const [projectStart, setProjectStart] = useState<ProjectStart>();
  const [isWorktreeFailed, setWorktreeFailed] = useState(false);
  const startChoices = {projectId, folder: working, workspace, incognito: isIncognito};
  const start = startOf(startChoices, projectStart);
  const chooseProject = (id: string | null) => (setFailure(''), setWorktreeFailed(false), setProjectId(id), setWorking(null), setWorkspace(null));
  const policy = project?.modelPolicy;
  const offeredModels = projectModels(models, policy);
  const preferredModel = (available: readonly AvailableModel[] | undefined, savedDefault: ModelChoice | undefined = defaults.model) => {
    const allowed = projectModels(available, policy);
    if (chosenModel && modelAllowed(policy, chosenModel) && (!allowed || modelOf(allowed, chosenModel))) return chosenModel;
    return projectModelChoice(available, savedDefault, policy);
  };
  const [account, setAccount] = useState<Binding>();
  const [isUnavailable, setUnavailable] = useState(false);
  // Counts the reads of the pickers' lists: one each time Aux mode opens or the page is come back to (a model connected in Settings meanwhile).
  const [reads, setReads] = useState(0);
  const [browserFallbackDictation] = useState(() => browserDictation((globalThis as {chrome?: {auxBrowserPreferences?: Record<string, unknown>}}).chrome?.auxBrowserPreferences));
  const [speechStatus, setSpeechStatus] = useState<DictationStatus>();
  const accountIdRef = useRef<number | undefined>(undefined);
  accountIdRef.current = account?.accountId;
  const dictation = useMemo(
    () => createConfiguredDictation({
      loadDaemon: around.loadDaemon,
      fallback: browserFallbackDictation,
      getAccountId: () => accountIdRef.current,
    }),
    [around.loadDaemon, browserFallbackDictation],
  );
  const canDictate = Boolean(
    browserFallbackDictation
    || (typeof navigator !== 'undefined' && Boolean(navigator.mediaDevices?.getUserMedia)),
  );
  const [isDictating, setDictating] = useState(false);
  const [isStartingDictation, setStartingDictation] = useState(false);
  const dictationRange = useRef({start: 0, end: 0});
  const startDictation = async () => {
    if (!canDictate || isStartingDictation) return;
    dictationRange.current = editor.selectedTextRange();
    setStartingDictation(true);
    setFailure('');
    try {
      const words = project ? await around.loadDaemon().then(async daemon => {
        const {accountId} = await daemon.binding();
        const fresh = await daemon.query('projects.get', {accountId, projectId: project.id}) as Pick<Project, 'dictationVocabulary'> | undefined;
        return fresh?.dictationVocabulary;
      }).catch(() => project.dictationVocabulary) : undefined;
      await dictation.start(words);
      if (editor.mode() === 'ask' && editor.field.isConnected) setDictating(true);
      else dictation.discard?.();
    } catch (error) {
      setFailure(messageOf(error) || t('Dictation couldn’t start.'));
    } finally {
      setStartingDictation(false);
    }
  };
  const insertDictation = (heard: string) => {
    const draft = editor.text(), {start, end} = dictationRange.current;
    const before = draft.slice(0, start), after = draft.slice(end);
    const insert = (before && !/\s$/.test(before) ? ' ' : '') + heard + (after && !/^[\s.,;:!?)]/.test(after) ? ' ' : '');
    editor.write(before + insert + after);
  };
  const isOpen = mode === 'ask';
  // Aux mode's editor, lists and commands (AskRich.tsx) come with the composer's editor the first time Aux mode is shown, after the first frame.
  const [askRich, setAskRich] = useState<{default: ComponentType<AskRichProps>}>();
  const richApi = useRef<AskRichApi>(undefined);
  useEffect(() => void (isOpen && !askRich && loadAskRich ? loadAskRich().then(setAskRich, () => {}) : undefined), [isOpen, askRich]);
  const model = preferredModel(models);
  // The pickers' lists are read when Aux mode opens and again when the page is come back to or activated from prerender/bfcache.
  useEffect(() => {
    if (!isOpen) return;
    // Back from another tab is a visibility change; back from another window, a focus; prerender/bfcache activation fires prerenderingchange/pageshow.
    const readAgain = () => document.visibilityState === 'visible' && setReads(count => count + 1);
    const unsubSpeech = subscribeSpeechConfigChanged(() => setReads(count => count + 1));
    window.addEventListener('focus', readAgain);
    window.addEventListener('pageshow', readAgain);
    document.addEventListener('visibilitychange', readAgain);
    document.addEventListener('prerenderingchange', readAgain);
    return () => {
      unsubSpeech();
      window.removeEventListener('focus', readAgain);
      window.removeEventListener('pageshow', readAgain);
      document.removeEventListener('visibilitychange', readAgain);
      document.removeEventListener('prerenderingchange', readAgain);
    };
  }, [isOpen]);
  // Follow live daemon inventory/settings/project updates while Ask mode is open (loaded lazily so Search mode stays small).
  useEffect(() => {
    if (!isOpen || !account) return;
    let isCurrent = true;
    let stop: (() => void) | undefined;
    const refresh = () => setReads(count => count + 1);
    void (async () => {
      const subscribe = around.subscribe ?? await around.loadDaemon().then(async daemon => (
        typeof (daemon as Partial<Daemon>).socketAddress === 'function' ? (await import('../../platform/event-bus.ts')).eventBus(daemon) : undefined
      ), () => undefined);
      if (!isCurrent || !subscribe) return;
      stop = subscribe(
        ['models:inventory-changed', 'settings:changed', 'project:updated'],
        event => {
          if (event.name === 'settings:changed') {
            const key = event.data.key;
            if (typeof key === 'string' && !CHAT_SETTINGS.has(key)) return;
          }
          refresh();
        },
        refresh,
        () => {
          if (modelsRef.current === undefined || !defaultsRef.current.model) refresh();
        },
      );
    })();
    return () => {
      isCurrent = false;
      stop?.();
    };
  }, [isOpen, account?.accountId, around.subscribe]);
  useEffect(() => {
    if (!isOpen) return;
    let isCurrent = true;
    const controller = new AbortController();
    let modelsRetry: ReturnType<typeof setTimeout> | undefined;
    let settingsRetry: ReturnType<typeof setTimeout> | undefined;
    let startRetry: ReturnType<typeof setTimeout> | undefined;
    const timedQuery = (daemon: Daemon, path: string, input: object) => {
      const request = new AbortController();
      const abort = () => request.abort(controller.signal.reason);
      if (controller.signal.aborted) abort();
      else controller.signal.addEventListener('abort', abort, {once: true});
      const timer = setTimeout(() => request.abort(new DOMException('Request timed out.', 'TimeoutError')), MODEL_QUERY_TIMEOUT_MS);
      return daemon.query(path, input, request.signal).finally(() => {
        clearTimeout(timer);
        controller.signal.removeEventListener('abort', abort);
      });
    };
    const start = (startAttempt = 0) => void around.loadDaemon().then(async daemon => {
      const binding = await daemon.binding().catch(() => undefined);
      if (!isCurrent) return;
      // No connected account for this profile (8.2): the toolbar keeps its shape, every control disabled.
      if (!binding) return void (setUnavailable(true), modelsRef.current === undefined && setModels([]));
      setUnavailable(false);
      setAccount(binding);
      const {accountId} = binding;
      let settingsInFlight = false;
      let rereadSettingsAfter = false;
      const readSettings = (attempt = 0) => {
        if (!isCurrent) return;
        if (settingsInFlight) {
          rereadSettingsAfter = true;
          return;
        }
        settingsInFlight = true;
        clearTimeout(settingsRetry);
        void timedQuery(daemon, 'settings.getAll', {accountId}).then(all => {
          settingsInFlight = false;
          if (!isCurrent) return;
          const next = defaultsOf(all);
          defaultsRef.current = next;
          setDefaults(next);
          if (rereadSettingsAfter) {
            rereadSettingsAfter = false;
            if (!next.model) readSettings(0);
          }
        }, () => {
          settingsInFlight = false;
          if (!isCurrent) return;
          rereadSettingsAfter = false;
          if (attempt < MAX_LOAD_RETRIES) settingsRetry = setTimeout(() => readSettings(attempt + 1), Math.min(4_000, 1_000 * 2 ** attempt));
        });
      };
      const readProjects = () => {
        if (isIncognito) return;
        void timedQuery(daemon, 'projects.list', {accountId}).then(list => isCurrent && setProjects(((Array.isArray(list) ? list : []) as Project[]).filter(project => !project.archivedAt)), () => {});
      };
      const readModels = (isRetry = false, attempt = 0) => {
        clearTimeout(modelsRetry);
        void timedQuery(daemon, 'models.listAvailable', {accountId}).then(list => {
          if (!isCurrent) return;
          const next = Array.isArray(list) ? (list as AvailableModel[]) : [];
          modelsRef.current = next;
          setModels(next);
          // Re-read settings if this was a retry or if defaultModel wasn't loaded yet (e.g. daemon just adopted the first provider).
          if (isRetry || !defaultsRef.current.model) readSettings(0);
          if (isRetry) readProjects();
        }, failure => {
          if (!isCurrent) return;
          // The daemon can answer the cached binding before its model service has finished starting or stall briefly.
          // Keep the picker pending (or keep previously loaded models) and ask again.
          if (isUnreachable(failure)) modelsRetry = setTimeout(() => readModels(true, attempt + 1), Math.min(4_000, 1_000 * 2 ** attempt));
          else if (modelsRef.current === undefined) {
            modelsRef.current = [];
            setModels([]);
          }
        });
      };
      readModels();
      readSettings();
      readProjects();
      void fetchDictationStatus(daemon, accountId).then(status => {
        if (isCurrent && status) setSpeechStatus(status);
      });
    }, failure => {
      if (!isCurrent) return;
      if (isUnreachable(failure)) startRetry = setTimeout(() => start(startAttempt + 1), Math.min(4_000, 1_000 * 2 ** startAttempt));
      else if (modelsRef.current === undefined) {
        modelsRef.current = [];
        setModels([]);
      }
    });
    start();
    return () => {
      isCurrent = false;
      controller.abort();
      clearTimeout(modelsRetry);
      clearTimeout(settingsRetry);
      clearTimeout(startRetry);
    };
  }, [isOpen, reads]);
  // A disconnected profile is asked again every 2 s, as the rest of the page does, until it connects.
  useEffect(() => {
    if (!isUnavailable) return;
    const timer = setTimeout(() => setReads(count => count + 1), RETRY_ACCOUNT_MS);
    return () => clearTimeout(timer);
  }, [isUnavailable, models]);
  // No provider or agent CLI is connected: Send is off and the panel says where one is added, as in every composer.
  const lacksModel = !isUnavailable && hasNoModel(models);
  const projectLacksModel = !!policy?.allowedProviders.length && !lacksModel && hasNoModel(offeredModels);
  const noProjectModel = t('No connected models are allowed in this Project.');
  /** A folder that goes with the message as context. */
  const attachFolder = (path: string) => {
    const clean = path.replace(/\/+$/, '');
    setAttachments(current => [...current, {id: crypto.randomUUID(), type: 'directory', name: clean.split('/').at(-1) ?? clean, path: clean}]);
  };
  /** Work in folder: the chat works in `folder`, in the Project that holds it, made without asking when none does. */
  const workIn = async (folder: string) => {
    try {
      const daemon = await around.loadDaemon();
      const {accountId} = await daemon.binding();
      const found = await daemon.mutate('projects.forFolder', {accountId, folder}) as {project: Project & {workspacePath: string}; folder: string; git: boolean};
      setProjects(current => (current.some(each => each.id === found.project.id) ? current : [...current, found.project]));
      if (found.project.id !== projectId) (setProjectId(found.project.id), setWorkspace(null));
      setWorking({path: found.folder, projectName: found.project.name, projectFolder: found.project.workspacePath, git: found.git});
      setFailure('');
      setWorktreeFailed(false);
    } catch (error) {
      setFailure(messageOf(error) || t('That folder can’t be used.'));
    }
  };
  // The drop listener is set once while Aux mode is open; it works in a folder with the choices as they are now.
  const workInLatest = useRef(workIn);
  workInLatest.current = workIn;
  /** New worktree chosen: the Project keeps a worktree ready, so the chat's start takes it. */
  const warmWorktree = (next: Workspace) => {
    if (next !== 'worktree' || !projectId || isIncognito) return;
    void around.loadDaemon().then(async daemon => daemon.mutate('projects.warmWorktree', {accountId: (await daemon.binding()).accountId, id: projectId, ...(working ? {folder: working.path} : {})})).catch(() => {});
  };
  // The chosen Project's own start (in git? Local or New worktree?), read as it is chosen; its default New worktree readies one.
  useEffect(() => {
    setProjectStart(undefined);
    if (!projectId || isIncognito || !isOpen) return;
    let isCurrent = true;
    void around.loadDaemon().then(async daemon => {
      const {accountId} = await daemon.binding();
      const fresh = await daemon.query('projects.get', {accountId, projectId}) as {newChat?: ProjectStart} | undefined;
      if (!isCurrent || !fresh?.newChat) return;
      setProjectStart(fresh.newChat);
      if (fresh.newChat.workspace === 'worktree' && fresh.newChat.git) void daemon.mutate('projects.warmWorktree', {accountId, id: projectId}).catch(() => {});
    }).catch(() => {});
    return () => void (isCurrent = false);
  }, [projectId, isIncognito, isOpen]);
  /** A chat made from this page, with the panel's choices; `make` says what starts it. The page then shows the chat. */
  const launch = async (message: string, make: (daemon: Daemon, fields: object, accountId: number) => Promise<{id: string}>, sent: Message[] = []) => {
    if (isSending || isDictating || isStartingDictation || projectLacksModel || (!message.trim() && !attachments.length)) return;
    const sentDraft = editor.text();
    setSending(true);
    setFailure('');
    setWorktreeFailed(false);
    try {
      const daemon = await around.loadDaemon();
      const binding = await daemon.binding();
      const {accountId} = binding;
      // Return pressed before the pickers' lists arrived, or while none was connected: the models are read first, so the same rule holds.
      const available = models?.length ? models : (await daemon.query('models.listAvailable', {accountId}).then(list => (Array.isArray(list) ? (list as AvailableModel[]) : []), () => undefined));
      if (hasNoModel(available)) return void (setModels(available), setSending(false));
      if (hasNoModel(projectModels(available, policy))) return void (setFailure(noProjectModel), setSending(false));
      const loadedDefaults = chosenModel || defaultsRef.current.model ? defaultsRef.current : await daemon.query('settings.getAll', {accountId}).then(all => {
        const next = defaultsOf(all);
        defaultsRef.current = next;
        setDefaults(next);
        return next;
      }, () => defaultsRef.current);
      const model = preferredModel(available, loadedDefaults.model);
      const browserBinding = await around.browserBinding?.(binding).catch(() => undefined);
      const created = await make(daemon, {
        accountId,
        trigger: {type: 'user', source: 'new-tab'},
        ...newChatAccessFields(chosen, defaults.permissionMode, around.storage),
        ...(model ? {model} : {}),
        ...(projectId && !isIncognito ? {projectId, ...startFields(startChoices, projectStart)} : {}),
        ...(isIncognito ? {incognito: true} : {}),
        ...(browserBinding ? {browserBinding} : {}),
      }, accountId);
      editor.saveAfterSend(leftAfterSend(sentDraft, editor.text()), attached.current.filter(item => !attachments.includes(item) && tokenOf(item)));
      // The chat page draws the chat as made, with its first message and these models, in its first frame (handoff.ts); a
      // chat made with a message reads as running from it, as a chat's own composer shows one it has sent.
      const handed = handOpenedChat(sessionStorage, {accountId: String(accountId), session: {...created, ...(sent.length ? {status: 'running'} : {})} as Session, messages: sent, models: available, at: around.now()});
      showChat(accountId, created.id, handed ? 'handed' : undefined);
    } catch (error) {
      // The text stays, with the reason; a worktree that couldn't be made can be tried again as it is.
      setWorktreeFailed(isWorktreeFailure(error));
      setFailure(messageOf(error) || t('Could not start the chat.'));
      setSending(false);
    }
  };
  /** A message with the mentions attached, the skills it names and `extra` (a command of the person's). */
  const send = (message: string, extra: Attachment[] = []) => {
    const entries = entriesToSend(message, [...attachments, ...(richApi.current?.activated(message) ?? []), ...extra], around.now());
    return launch(message, (daemon, fields) => daemon.mutate('sessions.createAndPrompt', {...fields, message: entries}) as Promise<{id: string}>, entries);
  };
  /** `/goal <objective>`: the chat is made, then the goal is set on it, as a chat's composer does, with the box's attachments. */
  const startGoal = (goal: Extract<GoalCommand, {action: 'set'}>) => {
    const request = (accountId: number, sessionId: string) => goalRequest(accountId, sessionId, goal, attachments, around.now());
    void launch(goal.objective, async (daemon, fields, accountId) => {
      const created = (await daemon.mutate('sessions.create', fields)) as {id: string};
      await daemon.mutate('sessions.goal', request(accountId, created.id));
      return created;
    });
  };
  const startSwarm = (prompt: string) => {
    const context = [...attachments, ...(richApi.current?.activated(prompt) ?? [])];
    void launch(prompt, async (daemon, fields, accountId) => {
      const created = await daemon.mutate('sessions.create', fields) as {id: string};
      await daemon.mutate('swarm.start', {accountId, sessionId: created.id, prompt,
        ...(context.length ? {message: entriesToSend(prompt, context, around.now())} : {})});
      writeStored(swarmPanelKey(created.id), '1');
      return created;
    });
  };
  // Return can arrive before the editor chunk. Handle built-in tasks here so an early
  // keystroke never turns a slash command into an ordinary prompt.
  const submit = (message: string) => {
    const task = /^\/(goal|swarm)(?:\s+([\s\S]*))?$/.exec(message.trim());
    if (!task) return richApi.current?.runTyped() ? undefined : void send(message);
    const prompt = task[2]?.trim();
    if (!prompt) return editor.write(`/${task[1]} `);
    if (task[1] === 'swarm') return startSwarm(prompt);
    const goal = goalCommand(prompt);
    return goal.action === 'set' ? startGoal(goal) : setFailure(t('No goal is set. Type /goal and what done means.'));
  };
  useEffect(() => {
    editor.handlers.submitAsk = submit;
    // A message sent before this was ready is sent now, once.
    const waiting = editor.pending.ask;
    editor.pending.ask = undefined;
    if (waiting) submit(waiting);
    return () => void delete editor.handlers.submitAsk;
  }, [editor, attachments, access, model, models, projectId, project, isSending, isDictating, isStartingDictation]);
  /** Files from the chooser, a paste or a drop: attached, or refused with the reason (not taken, larger than the limit, not read). */
  const attach = (files: File[], extraNotice = '') => {
    if (!files.length) {
      if (extraNotice) setFailure(extraNotice);
      return;
    }
    void attachedFiles(files).then(
      added => (setAttachments(current => [...current, ...added.attached]), (added.notice || extraNotice) ? setFailure(added.notice || extraNotice) : undefined),
      () => {},
    );
  };
  // Pasted files are attached; those pasted before this was ready are attached now.
  // A draft keeps the mentions that make its pills, as a chat's does (draft-store.ts).
  useEffect(() => {
    const restore = (kept: readonly unknown[]) => setAttachments(current => [...current, ...(kept as Attachment[]).filter(each => !current.some(have => have.id === each.id))]);
    editor.handlers.attachments = () => attached.current.filter(tokenOf);
    editor.handlers.restoreAttachments = restore;
    if (editor.pending.draftAttachments.length) restore(editor.pending.draftAttachments);
    editor.pending.draftAttachments = [];
    return () => (delete editor.handlers.attachments, void delete editor.handlers.restoreAttachments);
  }, [editor]);
  useEffect(() => {
    editor.attachmentsChanged();
  }, [attachments]);
  useEffect(() => {
    editor.handlers.files = attach;
    const waiting = editor.pending.files.splice(0);
    if (waiting.length) attach(waiting);
    return () => void delete editor.handlers.files;
  }, [editor]);
  useEffect(() => void slot('nt-omnibox')?.toggleAttribute('aria-busy', isSending), [isSending]);
  // Files dropped on the card in Aux mode are attached (8); a folder is where the new chat works.
  useEffect(() => {
    const card = slot('nt-omnibox') as HTMLElement | null;
    if (!card || !isOpen) return;
    const hasFiles = (event: DragEvent) => event.dataTransfer?.types.includes('Files') === true;
    const over = (event: DragEvent) => (hasFiles(event) ? (event.preventDefault(), setDropping(true)) : undefined);
    const leave = (event: DragEvent) => (card.contains(event.relatedTarget as Node | null) ? undefined : setDropping(false));
    const drop = (event: DragEvent) => {
      if (!hasFiles(event)) return;
      event.preventDefault();
      setDropping(false);
      const {files, folders, hasFolder} = droppedFiles(event.dataTransfer!);
      // The first folder dropped is where the chat works; any more go with the message as context.
      const [workHere, ...others] = isIncognito ? [] : folders;
      if (workHere) void workInLatest.current(workHere.path);
      for (const folder of workHere ? others : folders) attachFolder(folder.path);
      attach(files, hasFolder ? FOLDER_DROP_NOTICE : '');
    };
    const end = () => setDropping(false);
    card.addEventListener('dragenter', over);
    card.addEventListener('dragover', over);
    card.addEventListener('dragleave', leave);
    card.addEventListener('drop', drop);
    window.addEventListener('blur', end);
    return () => (card.removeEventListener('dragenter', over), card.removeEventListener('dragover', over), card.removeEventListener('dragleave', leave), card.removeEventListener('drop', drop), window.removeEventListener('blur', end));
  }, [isOpen]);
  const panel = slot('nt-panel');
  const card = slot('nt-card');
  const hasText = typed.trim() !== '';
  const canSend = (hasEdited && hasText) || attachments.length > 0;
  // With something to send, the microphone and Send take the mode switch's place, and it comes back when the box is
  // empty again (first-frame.css, .nt-card[data-composing]); Tab still changes the mode.
  const isComposing = isOpen && (canSend || isSending);
  useEffect(() => void card?.toggleAttribute('data-composing', isComposing), [card, isComposing]);
  const tabs = useMemo(() => {
    const bridge = around.bridge;
    if (!bridge || isIncognito) return;
    const listed = new Map<string, {name: string; targetId: string; url: string}>();
    return {
      async list() {
        const result = await bridge('Aux.listTabs', {}) as {items?: ListedTab[]};
        listed.clear();
        return mentionItems(result.items ?? [], []).flatMap(({id, name, tab}) => {
          if (!tab || !/^https?:/.test(tab.url)) return [];
          listed.set(id, {name, targetId: tab.targetId, url: tab.url});
          return [{id, name, url: tab.url}];
        });
      },
      async choose(id: string) {
        const page = listed.get(id);
        const ref = page && await captureMentionedTab(page.targetId, page.url);
        if (!ref || !page || ref.url !== page.url) throw new Error('Tab changed');
        editor.setMode('ask');
        addAttachment({type: 'tab', id, name: page.name, ...ref});
        requestAnimationFrame(() => editor.focusField());
      },
    };
  }, [around.bridge, isIncognito, editor]);
  const search = () => {
    editor.focusField();
    box.enter();
  };
  const unavailable = isUnavailable ? {'data-aux-account-unavailable': '', title: t('AI options are unavailable until this browser profile connects.')} : {};
  const plus = isUnavailable ? (
    <button type="button" className="kit-button kit-button--ghost kit-button--icon-sm kit-button--pill composer-row__lead" aria-label={t('Composer options')} disabled>
      <Plus size={16} strokeWidth={1.75} aria-hidden />
    </button>
  ) : (
    <PlusMenu
      choices={{
        trigger: t('Add tabs or files'), tabs,
        ...(around.bridge ? {pickFolder: () => around.bridge!('Aux.pickDirectory', {prompt: t('Attach a folder to this chat')}) as Promise<{status?: string; path?: string}>} : {}),
      }}
      isStreaming={false}
      project={projects.length && !isIncognito ? {projects, current: projectId, onChoose: id => chooseProject(projectId === id ? null : id)} : undefined}
      working={!isIncognito && working && projectId ? {name: working.projectName, folder: folderLabel(working), path: working.path} : undefined}
      workIn={around.bridge && !isIncognito ? path => void workIn(path) : undefined}
      onFiles={attach}
      onFolder={attachFolder}
    />
  );
  const end = isUnavailable && isOpen ? (
    <button type="button" className="kit-button kit-button--ghost kit-button--icon-sm kit-button--pill" aria-label={t('Dictate')} disabled>
      <Mic size={16} strokeWidth={1.75} aria-hidden />
    </button>
  ) : (
    <>
      {canDictate && !isUnavailable ? <DictateButton isFilled={false} isDisabled={isStartingDictation || isDictating} onStart={() => { editor.setMode('ask'); void startDictation(); }} /> : null}
      <SendSlot isShown={isOpen ? isComposing : hasText} label={isOpen ? t('Send') : t('Search')} canSend={isOpen ? canSend && !lacksModel && !projectLacksModel && !isDictating : hasText} isSending={isSending} onSend={isOpen ? () => submit(editor.text()) : search} />
    </>
  );
  const below = isUnavailable ? unavailableBelow() : {
    start: (
      <>
        <AccessMenu access={access} onChange={setAccess} />
        {start.git ? <WorkspaceMenu workspace={start.workspace} isMaking={isSending && start.workspace === 'worktree'} onChange={next => (setWorktreeFailed(false), setFailure(''), setWorkspace(next), warmWorktree(next))} /> : null}
      </>
    ),
    end: <ModelMenu available={offeredModels} current={model} needsImages={hasPictures} onChoose={setModel} {...(account ? {onSettings: () => around.open(auxAddress(`/u/${account.accountId}/settings/model`))} : {})} />,
  };
  const noticeSlot = slot('nt-notice');
  const belowSlot = slot('nt-below'), plusSlot = slot('nt-plus'), endSlot = slot('nt-end');
  return (
    <>
      {noticeSlot && isOpen && (failure || projectLacksModel) ? createPortal(
        <ComposerNotice
          message={failure || noProjectModel}
          onRetry={isWorktreeFailed && failure ? () => submit(editor.text()) : undefined}
          {...(failure ? {onDismiss: () => setFailure('')} : {})}
        />, noticeSlot) : null}
      {card && isOpen && isDictating ? createPortal(<DictationView
        api={dictation}
        engineLabel={activeDictationEngineLabel(speechStatus)}
        {...(account ? {onOpenVoiceSettings: () => around.open(auxAddress(`/u/${account.accountId}/settings/voice`))} : {})}
        onText={insertDictation}
        onFailure={setFailure}
        onDone={() => {
          setDictating(false);
          requestAnimationFrame(() => editor.focusField());
        }}
      />, card) : null}
      {plusSlot ? createPortal(<span className="nt-line-part" onClickCapture={() => editor.setMode('ask', 'menu')} {...unavailable}>{plus}</span>, plusSlot) : null}
      {endSlot ? createPortal(<span className="nt-line-part" {...(isOpen ? unavailable : {})}>{end}</span>, endSlot) : null}
      {panel
        ? createPortal(
            <AskPanel
              isUnavailable={isUnavailable}
              hasNoModel={lacksModel}
              isOpen={isOpen}
              attachments={chipAttachments(typed, attachments)}
              onRemove={removeAttachment}
            />,
            panel,
          )
        : null}
      {belowSlot ? createPortal(<div className="nt-below" data-open={isOpen} inert={!isOpen}><div className="nt-below__inside"><ControlsBelow {...below} /></div></div>, belowSlot) : null}
      {askRich ? (
        <askRich.default editor={editor} around={around} isIncognito={isIncognito} typed={typed} attached={attached} attachments={attachments} models={offeredModels} model={model} account={account} projectId={projectId} card={card} api={richApi} attach={attach} addAttachment={addAttachment} fail={setFailure} send={(message, extra) => void send(message, extra)} />
      ) : null}
      {card && isDropping && !isDictating ? createPortal(
        <div className="nt-drop" role="status">
          {isIncognito ? <Paperclip size={16} strokeWidth={1.75} aria-hidden /> : <FolderInput size={16} strokeWidth={1.75} aria-hidden />}
          {isIncognito ? t('Drop to attach') : t('Drop files to attach, or a folder to work in it')}
        </div>,
        card,
      ) : null}
    </>
  );
}

const RETRY_ACCOUNT_MS = 2_000;
const MODEL_QUERY_TIMEOUT_MS = 10_000;
const MAX_LOAD_RETRIES = 4;
/** The attachments a draft keeps: the ones that are pills in its text. */

/** Aux mode's controls under the card while this profile has no connected account (8.2), in their places and disabled: the
 * Project and the access at the start, the model and the effort at the end. */
function unavailableBelow() {
  const trigger = 'kit-button kit-button--ghost kit-button--xs kit-button--pill composer-trigger';
  return {
    start: (
      <>
        <button type="button" className={trigger} disabled>
          <Folder size={14} strokeWidth={1.75} aria-hidden />
          <span className="composer-trigger__label">{t('No project')}</span>
        </button>
        <button type="button" className={trigger} disabled>
          <Zap size={14} strokeWidth={1.75} aria-hidden />
          <span className="composer-trigger__label">{t('Act without asking')}</span>
        </button>
      </>
    ),
    end: (
      <>
        <button type="button" className={trigger} disabled>
          <span className="composer-trigger__label">{t('Model unavailable')}</span>
        </button>
        <button type="button" className={trigger} disabled>
          <span className="composer-trigger__label">{t('Reasoning unavailable')}</span>
        </button>
      </>
    ),
  };
}

/** Everything that waits for the daemon: nothing a keystroke changes. Over Home, the New chat section, and under it, the
 * Chats section (Sections.tsx); at Home's head and foot the hints that they are there, unless Appearance leaves them out
 * (hints.ts), with Aux 101 over the foot the first time. */
const WidgetShelf = lazy(() => import('../../widgets/WidgetShelf.tsx').then(module => ({default:module.WidgetShelf})));

function Rest({around, slot, showChat, welcome, badgeSeen, whatsNewSeen, loadNewChat, editor}: Pick<NewTabProps, 'around' | 'slot' | 'showChat' | 'welcome' | 'badgeSeen' | 'whatsNewSeen' | 'loadNewChat' | 'editor'>) {
  const account = useAccount(around);
  // Aux 101 waits for the member badge to show first (MemberBadge.tsx), unless the daemon gave up answering.
  const [isBadgeSettled, setBadgeSettled] = useState(!badgeSeen);
  const [paused, setPaused] = useState(false);
  const [isBadgeCardUp, setBadgeCardUp] = useState(false);
  const hasBadgeSettled = isBadgeSettled || agentLine({hasAccount: account.accountId !== undefined, waitedMs: account.waitedMs, isSigningRefused: account.isSigningRefused}) === 'failed';
  const chips = slot('nt-chips');
  useLayoutEffect(() => {
    // The measured height takes over from the static HTML before paint.
    document.documentElement.style.removeProperty('--aux-nt-first-display');
    if (!chips || document.documentElement.hasAttribute('data-new-tab-incognito') || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => {
      if (chips.querySelector('.widget-shelf[role="status"], .widget-shelf[data-arranging="true"], .nt-status')) return;
      try {
        localStorage.setItem('aux.new-tab.chips-size.v1', JSON.stringify([window.innerWidth, chips.clientHeight]));
      } catch { /* No persistent storage in this document. */ }
    });
    observer.observe(chips);
    return () => observer.disconnect();
  }, [chips]);
  const widgetHost = useMemo(() => ({
    loadDaemon: around.loadDaemon,
    open: around.open,
    space: async () => (await around.prefs.getOrganizationSnapshot?.())?.spaceId,
    onSpace: (fn: () => void) => {
      around.prefs.onOrganizationSyncChanged?.addListener(fn);
      return () => around.prefs.onOrganizationSyncChanged?.removeListener(fn);
    },
  }), [around]);
  useWarmLibrary(widgetHost);
  const nudges = slot('nt-nudges');
  const foot = slot('nt-foot');
  const head = slot('nt-head');
  const hasHints = useNewTabHints();
  // New chat's content is fetched once, when it is about to be wanted, and kept: it stays live while Home shows.
  const [content, setContent] = useState<ComponentType<NewChatProps>>();
  const [isWanted, setWanted] = useState(false);
  const loading = useRef<Promise<unknown>>(undefined);
  const home = useRef(() => {});
  const want = () => {
    if (!loadNewChat || loading.current) return;
    setWanted(true);
    loading.current = loadNewChat().then(loaded => setContent(() => loaded), failure => {
      // One that cannot come comes back Home, saying why; the next intent asks again.
      loading.current = undefined;
      setWanted(false);
      home.current();
      around.toaster.show({kind: 'error', title: messageOf(failure) || t('Could not start the chat.')});
    });
  };
  // Home's words go with the page to New chat, as they went to the new chat's page before: in its box, and Home's emptied.
  const chat = useRef<Chat>(undefined);
  const carried = useRef('');
  const carry = () => {
    if (!carried.current || !chat.current) return;
    chat.current.typed(carried.current);
    carried.current = '';
  };
  const {section, arrived, go} = useSections(to => {
    if (to !== -1 || !editor.text().trim()) return;
    carried.current = editor.text();
    editor.setText('');
    carry();
  }, want);
  home.current = () => (section === -1 ? go(0) : undefined);
  // Back on Home, by a swipe, a key, a click or Back, the field has the keys again (Chats and New chat took them).
  const wasAway = useRef(false);
  useEffect(() => {
    if (section === 0 && wasAway.current) editor.focusField();
    wasAway.current = section !== 0;
  }, [section]);
  return (
    <>
      {chips ? createPortal(<>
        <Suspense fallback={<ShelfPlaceholder surface="home" />}><WidgetShelf host={widgetHost} ask={around.ask} surface="home"/></Suspense>
        <Chips around={around} account={account} />
      </>, chips) : null}
      {nudges && account.accountId !== undefined ? createPortal(<Nudges around={around} accountId={account.accountId} paused={paused} onResumed={() => setPaused(false)} />, nudges) : null}
      {account.accountId !== undefined ? <UpdateBanner around={around} accountId={account.accountId} /> : null}
      {foot
        ? createPortal(
            <>
              {badgeSeen && account.accountId !== undefined ? <MemberBadge onPaused={setPaused} around={around} accountId={account.accountId} seen={badgeSeen} welcome={welcome} onSettled={() => setBadgeSettled(true)} onCard={setBadgeCardUp} /> : null}
              {welcome && hasBadgeSettled ? <Welcome flag={welcome} /> : null}
              {whatsNewSeen && hasBadgeSettled && !isBadgeCardUp ? <WhatsNew around={around} seen={whatsNewSeen} welcome={welcome} /> : null}
              {hasHints ? <ChatsHint onOpen={() => go(1)} /> : null}
            </>,
            foot,
          )
        : null}
      <Chats around={around} isOpen={section === 1} hasHint={hasHints} onClose={() => go(0)} onShow={showChat} />
      {loadNewChat && head && hasHints ? createPortal(<NewChatHint onIntent={want} onOpen={() => (want(), go(-1))} />, head) : null}
      {loadNewChat ? <NewChat isOpen={section === -1} isShown={section === -1 && arrived === -1} content={content} isWanted={isWanted} onChat={made => ((chat.current = made), carry())} /> : null}
    </>
  );
}

export function NewTab({editor, box, around, isIncognito, slot, showChat, loadAskRich, welcome, badgeSeen, whatsNewSeen, loadNewChat}: NewTabProps) {
  const notice = slot('nt-omnibox');
  return (
    <>
      <OmniboxParts editor={editor} box={box} slot={slot} onDrawn={around.onDrawn} />
      <Ask editor={editor} box={box} around={around} isIncognito={isIncognito} slot={slot} showChat={showChat} {...(loadAskRich ? {loadAskRich} : {})} />
      {isIncognito ? notice && createPortal(<p className="nt-incognito">{INCOGNITO_EXPLAINER}</p>, notice) : <Rest around={around} slot={slot} showChat={showChat} editor={editor} {...(welcome ? {welcome} : {})} {...(badgeSeen ? {badgeSeen} : {})} {...(whatsNewSeen ? {whatsNewSeen} : {})} {...(loadNewChat ? {loadNewChat} : {})} />}
      <Toasts toaster={around.toaster} />
    </>
  );
}
