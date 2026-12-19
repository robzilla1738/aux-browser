import {LEGACY_SLIPSTREAM_KEY, listenForSlipstreamChanges} from '../platform/slipstream.ts';
import {readStored, subscribeStored} from '../chat/code/stored.ts';
import {SlipstreamMark} from './SlipstreamMark.tsx';
import {ShelfPlaceholder} from '../widgets/ShelfPlaceholder.tsx';
import {useWarmLibrary} from '../widgets/use-library.ts';
import {
  AlertCircle,
  AppWindow,
  ArrowLeft,
  ArrowUpRight,
  Calculator,
  ClipboardList,
  Files,
  Image,
  Link2,
  Palette,
  Pin,
  PinOff,
  Power,
  Scan,
  Settings2,
  Sparkles,
  SquareTerminal,
  StickyNote,
  TextCursorInput,
  TextQuote,
  Trash,
  Type,
  CheckCircle2,
  CircleDot,
  Command,
  Copy,
  CornerDownLeft,
  ExternalLink,
  File,
  FolderOpen,
  Globe,
  Loader2,
  MessageSquare,
  Paperclip,
  RotateCw,
  Search,
  Zap,
} from 'lucide-react';
import {Suspense, lazy, startTransition, useDeferredValue, useEffect, useLayoutEffect, useMemo, useRef, useState} from 'react';
import {t} from '../strings/t.ts';
import {Keycaps} from '../kit/Keycaps.tsx';
import {chordKeys} from '../kit/shortcut.ts';
import {useTooltip} from '../kit/Tooltip.tsx';
import {MARK_PATHS, MARK_VIEW_BOX} from '../content/mark.ts';
import {
  actionTitles,
  launcherLexicalTier,
  matchingSnapshot,
  primaryResultPriority,
  type SearchSnapshot,
  secondaryActions,
  steadyResults,
  type LauncherAction,
  type LauncherData,
  type LauncherHost,
  type LauncherResult,
} from './launcher.ts';
import {LAUNCHER_FIELD_HEIGHT, LAUNCHER_WIDTH} from './popup.ts';
import {droppedFiles, FOLDER_DROP_NOTICE} from '../chat/composer/attachments.ts';
import {candidateFeatures} from '../search/candidates.ts';
import {prepareQuery} from '../search/lexical.ts';
import {createSemanticCache, isCacheableResult, type SemanticCache} from '../search/semantic-cache.ts';
import type {QuerySignalsReply} from '../search/types.ts';
import {parseInlineParamInput, requiredMissingParams, type CompiledPlaybook, type PlaybookRunResult} from '../platform/playbooks.ts';
import {matchScore} from './launcher.ts';
import {aiPrompt, expandSnippet, quicklinkAddress, systemCommand, takesArgument, usesClipboard, type Clip, type PasteReply, type ScriptRun} from './library.ts';
import {aiRow, clipRow, emptyRow, manageRow, quicklinkRow, scriptRow, snippetRow, systemRow, viewPlaceholder, type MiniView, type PowerRow} from './power.ts';
import {SYSTEM_COMMANDS} from './library.ts';

type Props = {
  host: LauncherHost;
  setSize(width: number, height: number, layout: 'launcher'): void;
  finish(restoreFocus: boolean): Promise<void>;
  compose(text: string, files?: File[], notice?: string): void;
  ask(question: string): void;
  resume(): void;
  selectScreen?: (() => void) | undefined;
  hasDraft: boolean;
  query: string;
  setQuery(text: string): void;
};

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));
const SETTLE_MS = 120;
const optionId = (id: string) => 'mini-choice-' + encodeURIComponent(id);
function symbol(row: LauncherResult) {
  const choice = row.choice;
  if (choice.kind === 'ask' || choice.kind === 'slipstream') return AuxMark;
  if (choice.kind === 'resume') return MessageSquare;
  if (choice.kind === 'playbook') return Zap;
  if (choice.kind === 'teach') return CircleDot;
  if (choice.kind === 'local') return choice.item.kind === 'file' ? File : AppWindow;
  if (choice.kind === 'view') return viewSymbol[choice.view];
  if (choice.kind === 'quicklink') return Link2;
  if (choice.kind === 'snippet') return TextQuote;
  if (choice.kind === 'ai') return Sparkles;
  if (choice.kind === 'system') return Power;
  if (choice.kind === 'script') return SquareTerminal;
  if (choice.kind === 'selection') return TextCursorInput;
  if (choice.kind === 'manage') return Settings2;
  if (choice.kind === 'clip') return {text: Type, link: Link2, color: Palette, files: Files, image: Image}[choice.clip.kind];
  if (choice.item.kind === 'aux-answer') return Calculator;
  if (choice.item.kind === 'chat') return MessageSquare;
  if (choice.item.kind === 'aux-command' || choice.item.kind === 'aux-settings') return Command;
  return Globe;
}

const POWER_KINDS = new Set(['view', 'quicklink', 'snippet', 'ai', 'system', 'script', 'clip', 'selection', 'manage']);
const viewSymbol: Record<MiniView, typeof Globe> = {
  clipboard: ClipboardList, snippets: TextQuote, quicklinks: Link2, ai: Sparkles, scripts: SquareTerminal, system: Power, note: StickyNote,
};

export function AuxMark() {
  return (
    <svg viewBox={MARK_VIEW_BOX} fill="currentColor" aria-hidden>
      {MARK_PATHS.map(d => <path key={d} d={d} />)}
    </svg>
  );
}

const actionIcons: Record<LauncherAction, typeof Globe> = {
  primary: ArrowUpRight, reveal: FolderOpen, 'copy-url': Copy, 'copy-path': Copy, attach: Paperclip,
  copy: Copy, 'ask-about': MessageSquare, pin: Pin, unpin: PinOff, delete: Trash, clear: Trash,
};
/** The keys an action in the ⌘K list answers to, shown beside it. */
const actionKeys: Partial<Record<LauncherAction, string>> = {
  reveal: 'Command+R', 'copy-path': 'Command+Shift+C', 'copy-url': 'Command+Shift+C', copy: 'Command+Shift+C',
  pin: 'Command+Shift+P', unpin: 'Command+Shift+P', delete: 'Control+X',
};
const pasteNotice = (reply: PasteReply) => !reply.pasted && reply.reason === 'accessibility'
  ? t('Copied. To paste for you, allow Aux in System Settings › Privacy & Security › Accessibility.')
  : !reply.pasted && reply.reason === 'failed' ? t('Copied, but macOS didn’t paste it. Press ⌘V to paste.') : '';
/** A row of one of Mini's lists that filters by what was typed: by title, then keyword or detail. */
function filtered(rows: PowerRow[], words: string, keywords: (row: PowerRow) => string = () => ''): PowerRow[] {
  const needle = words.trim();
  if (!needle) return rows;
  return rows.map(row => ({row, score: Math.max(matchScore(row.title, needle), matchScore(keywords(row), needle) - 1, (row.detail ?? '').toLocaleLowerCase().includes(needle.toLocaleLowerCase()) ? 1 : 0)}))
    .filter(each => each.score > 0).sort((a, b) => b.score - a.score).map(each => each.row);
}
/** The text of a copied entry, quoted for a question about it. */
const quoted = (value: string) => value.trim().split('\n').map(line => '> ' + line).join('\n') + '\n\n';

function ReturnCue() {
  return <CornerDownLeft className="mini-launcher__return" aria-hidden />;
}

/** The selected row's Actions, its tooltip naming it with its keys (⌘K). */
function ActionsButton({onPress}: {onPress(): void}) {
  const tooltip = useTooltip(<>{t('Actions')}<Keycaps keys={chordKeys('Command+K')} hasTip={false} /></>);
  return (
    <>
      <button type="button" className="mini-launcher__actions" aria-label={t('Actions')} aria-keyshortcuts="Meta+k" onClick={onPress} {...tooltip.trigger}>
        <small>{t('Actions')}</small><Keycaps keys={chordKeys('Command+K')} hasTip={false} />
      </button>
      {tooltip.tip}
    </>
  );
}

/** One selection wash under the rows, gliding to the selected one as ⌘T's does. */
function Highlight({top}: {top: number}) {
  return <div className="mini-launcher__highlight" aria-hidden style={{transform: 'translateY(' + top + 'px)'}} />;
}

function ResultIcon({row, source}: {row: LauncherResult; source: string | undefined}) {
  const [failed, setFailed] = useState<string>();
  const Fallback = symbol(row);
  return (
    // An app's or file's own icon is its whole tile; a site's favicon or a symbol stands bare, as on ⌘T.
    <span className="mini-launcher__icon" data-own={row.choice.kind === 'local' && !!source && source !== failed} aria-hidden="true">
      {source && source !== failed ? <img alt="" src={source} onError={() => setFailed(source)} /> : <Fallback />}
    </span>
  );
}

/** The selected copied entry in full under the list, with where and when it was copied. */
function ClipPreview({clip, power}: {clip: Clip; power: NonNullable<LauncherHost['power']>}) {
  const [detail, setDetail] = useState<{text: string; thumbnail?: string}>();
  const needsDetail = clip.kind === 'image' || clip.chars > clip.text.length;
  useEffect(() => {
    if (!needsDetail) return;
    const controller = new AbortController();
    // Skip rows crossed while holding the arrow key. Only the settled selection decodes an image.
    const timer = setTimeout(() => {
      void power.clipDetail(clip.id, controller.signal).then(value => {
        if (!controller.signal.aborted) setDetail(value);
      }, () => {}); // Keep the inline preview if the entry expired.
    }, 70);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [clip.id, needsDetail, power]);
  const when = new Date(clip.at).toLocaleString(undefined, {month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit'});
  const dimensions = clip.kind === 'image' && clip.width && clip.height ? t('Image ({1}×{2})', clip.width, clip.height) : undefined;
  const facts = [
    clip.appName,
    dimensions,
    clip.kind === 'text' || clip.kind === 'link' || clip.kind === 'color' ? (clip.chars === 1 ? t('1 character') : t('{1} characters', clip.chars.toLocaleString())) : undefined,
    clip.copies > 1 ? t('Copied {1} times', clip.copies) : undefined,
    when,
  ].filter(Boolean);
  return (
    <div className="mini-launcher__preview" aria-label={t('Preview')}>
      {clip.kind === 'image' ? (
        detail?.thumbnail
          ? <img className="mini-launcher__preview-image" src={detail.thumbnail} alt={dimensions ?? t('Image')} />
          : <p className="mini-launcher__preview-text mini-launcher__preview-text--quiet">{t('Image')}</p>
      ) : clip.kind === 'files' ? (
        <pre className="mini-launcher__preview-text">{(clip.files ?? []).join('\n')}</pre>
      ) : clip.kind === 'color' ? (
        <p className="mini-launcher__preview-text mini-launcher__preview-color"><span style={{background: clip.text}} aria-hidden />{clip.text}</p>
      ) : (
        <pre className="mini-launcher__preview-text">{detail?.text ?? clip.text}</pre>
      )}
      <small className="mini-launcher__preview-facts">{facts.join(' · ')}</small>
    </div>
  );
}

/** What a script command said, and what can be done with it. */
function ScriptOutcome({outcome, onCopy, onAsk, onRerun}: {outcome: {row: LauncherResult; status: 'running' | 'done'; run?: ScriptRun; error?: string; copied?: boolean}; onCopy(text: string): void; onAsk(text: string): void; onRerun(): void}) {
  const {run, error} = outcome;
  const failed = !!error || run?.ok === false;
  const text = error ?? (run ? (run.mode === 'fullOutput' ? run.output : run.last || run.output) : '');
  const seconds = run ? ' · ' + (run.durationMs / 1000).toFixed(1) + 's' : '';
  return (
    <div className="mini-launcher__outcome" role="status" aria-live="polite">
      <div className="mini-launcher__outcome-head">
        {outcome.status === 'running' ? <Loader2 className="mini-launcher__spin" aria-hidden /> : failed ? <AlertCircle className="mini-launcher__outcome-fail" aria-hidden /> : <CheckCircle2 className="mini-launcher__outcome-ok" aria-hidden />}
        <span className="mini-launcher__outcome-title">
          {outcome.status === 'running' ? t('Running {1}…', outcome.row.title)
            : run?.timedOut ? t('Stopped: it ran too long') + seconds
            : failed ? t('Failed') + (run?.exitCode !== null && run?.exitCode !== undefined ? ' · ' + t('exit code {1}', run.exitCode) : '') + seconds
            : t('Completed') + seconds}
        </span>
      </div>
      {outcome.status === 'done' && (
        <div className="mini-launcher__outcome-body">
          {text ? <pre className={failed && !run?.output ? 'mini-launcher__outcome-error' : 'mini-launcher__outcome-text'}>{text}</pre> : <p className="mini-launcher__outcome-meta">{t('It finished without output.')}</p>}
        </div>
      )}
      {outcome.status === 'done' && (
        <div className="mini-launcher__outcome-actions">
          {text && (
            <button type="button" className="kit-button kit-button--outline kit-button--xs" onClick={() => onCopy(text)}>
              <Copy size={13} aria-hidden />
              {outcome.copied ? t('Copied') : t('Copy output')}
            </button>
          )}
          {text && (
            <button type="button" className="kit-button kit-button--outline kit-button--xs" onClick={() => onAsk(text)}>
              <MessageSquare size={13} aria-hidden />
              {t('Ask Aux')}
            </button>
          )}
          <button type="button" className="kit-button kit-button--ghost kit-button--xs" onClick={onRerun}>
            <RotateCw size={13} aria-hidden />
            {t('Run again')}
          </button>
        </div>
      )}
    </div>
  );
}

function withAskPreference(rows: LauncherResult[], askLead: boolean | undefined): LauncherResult[] {
  if (askLead === undefined) return rows;
  const ask = rows.find(row => row.choice.kind === 'ask');
  if (!ask) return rows;
  const others = rows.filter(row => row !== ask);
  return askLead ? [ask, ...others] : [...others, ask];
}

const WidgetShelf = lazy(() => import('../widgets/WidgetShelf.tsx').then(module => ({default:module.WidgetShelf})));

function useSlipstream(host: LauncherHost) {
  const api = host.slipstreamPreferences;
  const [enabled, setEnabled] = useState(() => !api && readStored(LEGACY_SLIPSTREAM_KEY, null) === '1');
  useEffect(() => {
    if (!api) return subscribeStored(() => setEnabled(readStored(LEGACY_SLIPSTREAM_KEY, null) === '1'));
    let revision = 0;
    const refresh = () => {
      const request = ++revision;
      void api.getSlipstreamEnabled().then(value => {
        if (request === revision) setEnabled(value);
      }, () => {if (request === revision) setEnabled(false);});
    };
    const unsubscribe = listenForSlipstreamChanges(api, refresh);
    refresh();
    return () => {
      ++revision;
      unsubscribe();
    };
  }, [api]);
  return enabled && host.startLive;
}

export function Launcher({host, setSize, finish, compose, ask, resume, selectScreen, hasDraft, query, setQuery}: Props) {
  const slipstream = useSlipstream(host);
  const [opening, setOpening] = useState<LauncherData>({});
  const [found, setFound] = useState<SearchSnapshot>();
  const [selected, setSelected] = useState<string>();
  const [menu, setMenu] = useState<LauncherResult>();
  const [paramPrompt, setParamPrompt] = useState<{playbook: CompiledPlaybook; value: string}>();
  const [playbookOutcome, setPlaybookOutcome] = useState<{playbook: CompiledPlaybook; params?: Record<string, string | number | boolean>; status: 'running' | 'done'; result?: PlaybookRunResult; error?: string; copied?: boolean}>();
  const [actionIndex, setActionIndex] = useState(0);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [revision, setRevision] = useState(0);
  const [learning, setLearning] = useState<{query: string; context: LauncherData['context']; signals: QuerySignalsReply; semanticScores?: ReadonlyMap<string, number>}>();
  const [askLead, setAskLead] = useState<boolean>();
  const [showShortcuts, setShowShortcuts] = useState(false);
  // One of Mini's lists (clipboard history, snippets…) in place of search, with its own words typed.
  const [view, setView] = useState<MiniView>();
  const [viewQuery, setViewQuery] = useState('');
  const [clips, setClips] = useState<{query: string; clips: Clip[]}>();
  const [clipsRevision, setClipsRevision] = useState(0);
  const [note, setNote] = useState<string>();
  // What a row asks before it runs: the words for a quicklink, a script's arguments, the text for an AI command.
  const [prompt, setPrompt] = useState<{row: LauncherResult; specs: {placeholder: string; optional: boolean; secure: boolean}[]; index: number; values: string[]}>();
  // A step that can't be undone, said once more before it runs.
  const [confirm, setConfirm] = useState<{row: LauncherResult; action: LauncherAction; question: string}>();
  const [scriptOutcome, setScriptOutcome] = useState<{row: LauncherResult; args: string[]; status: 'running' | 'done'; run?: ScriptRun; error?: string; copied?: boolean}>();
  const noteArea = useRef<HTMLTextAreaElement>(null);
  const [visible, setVisible] = useState(!document.hidden);
  const [localIcons, setLocalIcons] = useState(() => new Map<string, string | null>());
  const pendingIcons = useRef(new Set<string>());
  const input = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const [scrollTop, setScrollTop] = useState(0);
  const keyboardSelection = useRef(false);
  const lock = useRef(false);
  /** The script run on screen: a run whose answer comes after the person left it (Escape, or Mini hid) is dropped. */
  const scriptRun = useRef(0);
  const isScriptRunning = useRef(false);
  /** The note as typed and not yet saved: written as Mini hides or leaves the note, so no keystroke is lost. */
  const unsavedNote = useRef<string | undefined>(undefined);
  const noteWrite = useRef(0);
  const composing = useRef(false);
  const semanticCache = useRef<SemanticCache>(undefined);
  const latestSources = useRef({opening, found});
  useLayoutEffect(() => {
    latestSources.current = {opening, found};
  }, [opening, found]);
  useEffect(() => {
    function refresh() {
      setRevision(value => value + 1);
      setOpening({});
      setLearning(undefined);
      setLocalIcons(icons => new Map([...icons].filter(([, icon]) => icon !== null)));
      semanticCache.current?.close();
      semanticCache.current = undefined;
      setMenu(undefined);
      setParamPrompt(undefined);
      setPlaybookOutcome(undefined);
      setSelected(undefined);
      input.current?.focus();
    }
    const onVisibility = () => {
      setVisible(!document.hidden);
      if (document.hidden) {
        setShowShortcuts(false);
        setLearning(undefined);
        semanticCache.current?.close();
        semanticCache.current = undefined;
        setMenu(undefined);
        setParamPrompt(undefined);
        setPlaybookOutcome(undefined);
        setSelected(undefined);
        setError('');
        flushNote();
        leaveScript();
        setView(undefined);
        setViewQuery('');
        setPrompt(undefined);
        setConfirm(undefined);
        setScriptOutcome(undefined);
      }
    };
    window.addEventListener('focus', refresh);
    window.addEventListener('pagehide', flushNote);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      flushNote();
      window.removeEventListener('focus', refresh);
      window.removeEventListener('pagehide', flushNote);
      document.removeEventListener('visibilitychange', onVisibility);
      semanticCache.current?.close();
    };
  }, []);
  useEffect(() => {
    if (!visible) return;
    const request = new AbortController();
    const publish = (patch: LauncherData) => {
      if (!request.signal.aborted) setOpening(prev => ({...prev, ...patch}));
    };
    const report = (err: unknown) => {
      if (!request.signal.aborted) console.warn('Mini launcher source:', message(err));
    };
    void host.load(publish, request.signal).catch(report);
    void host
      .apps()
      .then(apps => publish({apps}))
      .catch(report);
    return () => request.abort();
  }, [host, revision, visible]);
  useEffect(() => {
    const context = opening.context;
    if (!visible || !context || !host.readLedger) return;
    if (context.incognito) return;
    const spaceId = context.organization?.activeSpaceId;
    let cancelled = false;
    const refresh = () => void host.readLedger?.(spaceId).then(ledger => {
      if (!cancelled) setOpening(previous => ({...previous, ledger}));
    }).catch(() => {});
    refresh();
    const unsubscribe = host.rankingChanges?.(spaceId, refresh);
    return () => {
      cancelled = true;
      unsubscribe?.();
    };
  }, [host, opening.context, visible]);

  useEffect(() => {
    if (!visible || !opening.context) return;
    const request = new AbortController();
    void host
      .routines(request.signal)
      .then(routines => {
        if (!request.signal.aborted) setOpening(prev => ({...prev, routines}));
      })
      .catch(error => {
        if (!request.signal.aborted) console.warn('Mini routines:', message(error));
      });
    void host
      .playbooks?.(request.signal)
      .then(playbooks => {
        if (!request.signal.aborted) setOpening(prev => ({...prev, playbooks}));
      })
      .catch(() => {});
    void host
      .teach?.(request.signal)
      .then(teach => {
        if (!request.signal.aborted) setOpening(prev => ({...prev, teach}));
      })
      .catch(() => {});
    return () => request.abort();
  }, [host, opening.context, visible]);
  // Mini's own commands, read as it opens and again when Settings changes the library.
  const [libraryRevision, setLibraryRevision] = useState(0);
  useEffect(() => {
    const unsubscribe = host.power?.changes(() => setLibraryRevision(value => value + 1));
    return () => unsubscribe?.();
  }, [host]);
  useEffect(() => {
    if (!visible || !host.power) return;
    const request = new AbortController();
    void host.power.load(request.signal).then(power => {
      if (!request.signal.aborted) setOpening(prev => ({...prev, power}));
    }).catch(error => {
      if (!request.signal.aborted) console.warn('Mini commands:', message(error));
    });
    return () => request.abort();
  }, [host, visible, revision, libraryRevision]);
  // Clipboard history answers what is typed in its list, newest first, pinned entries on top.
  useEffect(() => {
    if (view !== 'clipboard' || !host.power) return;
    const request = new AbortController();
    const words = viewQuery.trim();
    const timer = setTimeout(() => {
      void host.power!.clips(words, request.signal).then(found => {
        if (!request.signal.aborted) setClips({query: words, clips: found});
      }).catch(cause => {
        if (!request.signal.aborted) setError(message(cause));
      });
    }, clips ? 60 : 0);
    return () => {
      clearTimeout(timer);
      request.abort();
    };
  }, [host, view, viewQuery, clipsRevision]);
  useEffect(() => {
    if (view !== 'note' || !host.power) return;
    let cancelled = false;
    setNote(undefined);
    void host.power.readNote().then(saved => {
      const text = unsavedNote.current ?? saved;
      if (cancelled) return;
      setNote(text);
      requestAnimationFrame(() => {
        noteArea.current?.focus();
        noteArea.current?.setSelectionRange(text.length, text.length);
      });
    }).catch(cause => {
      if (!cancelled) setError(message(cause));
    });
    return () => { cancelled = true; };
  }, [host, view]);
  useEffect(() => {
    if (view !== 'note' || note === undefined || !host.power) return;
    const timer = setTimeout(flushNote, 300);
    return () => clearTimeout(timer);
  }, [host, view, note]);
  useEffect(() => {
    const value = query.trim();
    if (!visible || !value) return;
    const request = new AbortController();
    const generation = opening.context?.generation;
    let pending: LauncherData = {};
    let batch: ReturnType<typeof setTimeout> | undefined;
    function flush(complete: boolean) {
      clearTimeout(batch);
      batch = undefined;
      if (request.signal.aborted) return;
      const patch = pending;
      pending = {};
      startTransition(() => setFound(prior => ({
        query: value, context: generation, complete,
        data: {...matchingSnapshot(prior, value, generation), ...patch},
      })));
    }
    function publish(data: LauncherData) {
      if (request.signal.aborted) return;
      Object.assign(pending, data);
      // Sources arriving a frame apart should enter in one ordered update. A slow
      // Spotlight response can still join after the browser results have painted.
      batch ??= setTimeout(() => flush(false), 32);
    }
    const report = (err: unknown) => {
      if (!request.signal.aborted) console.warn('Mini launcher search:', message(err));
    };
    const timer = setTimeout(async () => {
      const jobs = [host.files(value, request.signal).then(files => publish({files})).catch(report)];
      if (opening.context) jobs.push(host.search(value, opening.context, publish, request.signal).catch(report));
      await Promise.all(jobs);
      flush(true);
    }, 80);
    return () => {
      clearTimeout(timer);
      clearTimeout(batch);
      request.abort();
    };
  }, [query, host, opening.context, visible]);
  const termForSignals = query.trim();
  const generation = opening.context?.generation;
  useEffect(() => {
    const context = opening.context;
    if (!visible || !termForSignals || !context || !host.querySignals) return;
    let cancelled = false;
    let controller: AbortController | undefined;
    const timer = setTimeout(() => {
      controller = new AbortController();
      const signal = controller.signal;
      const {opening: source, found: snapshot} = latestSources.current;
      const matching = matchingSnapshot(snapshot, termForSignals, generation);
      const topLexicalTier = launcherLexicalTier(termForSignals, source.apps, matching);
      void Promise.resolve()
        .then(() => host.querySignals!(termForSignals, {
          surface: 'mini',
          pageAvailable: context.contextActions?.pageAvailable ?? false,
          selectedTabCount: context.contextActions?.selectedCount ?? 0,
          invokingApp: context.invokingApp,
          topLexicalTier,
        }, signal))
        .then(async signals => {
          if (cancelled) return;
          setLearning({query: termForSignals, context, signals});
          if (signals.available && host.embedBatch) {
            semanticCache.current ??= createSemanticCache({
              incognito: context.incognito,
              spaceId: context.organization?.activeSpaceId,
              onReset: () => setLearning(current => current && {...current, semanticScores: undefined}),
              indexedDB: globalThis.indexedDB,
              daemon: {mutate: async (path, input) => path === 'launcher.embedBatch' ? host.embedBatch!((input as {texts: string[]}).texts) : {available: false}},
            });
            const rows = host.rows(termForSignals, {...source, ...matching, signals}).map(row => ({key: row.id, kind: row.choice.kind === 'local' ? row.choice.item.kind : row.choice.kind === 'browser' ? row.choice.item.kind : 'aux-ask-query', title: row.title, subtitle: row.detail ?? ''})).filter(row => isCacheableResult(row.kind));
            await semanticCache.current.prime(rows);
            if (cancelled || !semanticCache.current) return;
            const semanticScores = semanticCache.current.scoreSemantic(signals.vectorSq8, signals.scale, rows);
            if (!context.incognito) void semanticCache.current.scheduleEmbedBatch(rows).catch(() => {});
            setLearning({query: termForSignals, context, signals, semanticScores});
          }
        })
        .catch(() => undefined);
    }, 40);
    return () => {
      cancelled = true;
      clearTimeout(timer);
      controller?.abort();
    };
  }, [termForSignals, host, opening.context, generation, visible]);

  const term = query.trim();
  const deferred = useDeferredValue(term);
  const rankedTerm = term && deferred;
  const currentLearning = learning?.context === opening.context ? learning : undefined;
  const learningPatch = useMemo(() => currentLearning?.query === rankedTerm ? {signals: currentLearning.signals, semanticScores: currentLearning.semanticScores} : {}, [currentLearning, rankedTerm]);
  const live = useMemo(() => host.rows(rankedTerm, {
    ...opening, ...matchingSnapshot(found, rankedTerm, generation), ...learningPatch, slipstream: !!slipstream,
  }), [host, rankedTerm, opening, found, generation, learningPatch, slipstream]);
  const isComplete = found?.query === term && found.context === generation && found.complete;
  const [due, setDue] = useState('');
  useEffect(() => {
    if (!term) return;
    const timer = setTimeout(() => setDue(term), SETTLE_MS);
    return () => clearTimeout(timer);
  }, [term]);
  // A local launch command is actionable immediately, even before file and history searches answer.
  const leading = live[0];
  const appPrefix = leading?.choice.kind === 'local' && leading.choice.item.kind === 'app' && leading.title.toLocaleLowerCase().startsWith(term.toLocaleLowerCase());
  const isSettled = rankedTerm === term && (isComplete || due === term || appPrefix || leading?.choice.kind === 'slipstream');
  // Before anything is typed: back to the chat left open, a new one, then the window's recent tabs.
  // Opened over another Mac app, Mini offers to ask about the text selected there.
  const invokingApp = opening.context?.invokingApp;
  const selectionApp = opening.power?.system && invokingApp && !invokingApp.bundleId.startsWith('dev.aux.') ? invokingApp : undefined;
  const openingRows = useMemo<LauncherResult[]>(() => [
    ...(hasDraft ? [{id: 'resume', title: t('Return to chat'), verb: t('Open'), choice: {kind: 'resume'} as const}] : []),
    {id: 'ask', title: t('Ask Aux'), verb: t('New chat'), choice: {kind: 'ask'}},
    ...(selectionApp ? [{id: 'selection', title: t('Ask About Selection in {1}', selectionApp.name), detail: t('Quote the text selected there in a new chat'), verb: t('Ask Aux'), choice: {kind: 'selection', app: selectionApp} as const}] : []),
    ...host.opening(opening),
  ], [hasDraft, host, opening, selectionApp]);
  // One of Mini's lists, filtered by what is typed in it. An editable list ends with the row that opens its settings.
  const viewRows = useMemo<LauncherResult[] | undefined>(() => {
    if (!view) return undefined;
    const library = opening.power?.library;
    const words = viewQuery.trim();
    let listed: PowerRow[];
    switch (view) {
      case 'clipboard':
        if (opening.power?.clipboard === false) return [{id: 'empty:clipboard', title: t('Clipboard history is off'), detail: t('Turn it on in Settings to keep what you copy'), verb: t('Open Settings'), choice: {kind: 'manage', view}}];
        if (!clips) return [];
        listed = clips.clips.map(clip => clipRow(clip));
        break;
      case 'snippets':
        listed = filtered((library?.snippets ?? []).map(snippetRow), words, row => row.choice.kind === 'snippet' ? row.choice.snippet.keyword : '');
        break;
      case 'quicklinks':
        listed = filtered((library?.quicklinks ?? []).map(quicklinkRow), words, row => row.choice.kind === 'quicklink' ? row.choice.link.keyword : '');
        break;
      case 'ai':
        listed = filtered((library?.aiCommands ?? []).map(aiRow), words);
        break;
      case 'scripts':
        listed = filtered((opening.power?.scripts ?? []).map(scriptRow), words, row => row.choice.kind === 'script' ? row.choice.script.packageName ?? '' : '');
        break;
      case 'system':
        listed = filtered(SYSTEM_COMMANDS.map(systemRow), words, row => row.choice.kind === 'system' ? systemCommand(row.choice.command).terms : '');
        break;
      case 'note':
        return [];
    }
    if (!listed.length) return [emptyRow(view, !!words)];
    return view === 'clipboard' || view === 'system' || words ? listed : [...listed, manageRow(view)];
  }, [view, viewQuery, opening.power, clips]);
  const shown = useRef<{term: string; rows: LauncherResult[]}>({term: '', rows: []});
  const rows = useMemo(() => {
    if (viewRows) return viewRows;
    if (!term) return openingRows;
    if (!isSettled) return withAskPreference(shown.current.rows, askLead);
    return withAskPreference(shown.current.term === term ? steadyResults(shown.current.rows, live) : live, askLead);
  }, [term, isSettled, live, askLead, openingRows, viewRows]);
  useLayoutEffect(() => {
    shown.current = {term: isSettled || !term ? term : shown.current.term, rows};
  }, [rows, isSettled, term]);
  // The field paints urgently. A key or click before the list has settled on the text in the field resolves against
  // that text, not the rows of the word before.
  function rowsForAction() {
    if (viewRows || isSettled || !term) return rows;
    const learned = currentLearning?.query === term ? {signals: currentLearning.signals, semanticScores: currentLearning.semanticScores} : {};
    return withAskPreference(host.rows(term, {...opening, ...matchingSnapshot(found, term, generation), ...learned, slipstream: !!slipstream}), askLead);
  }
  const activeIndex = selected ? Math.max(0, rows.findIndex(row => row.id === selected)) : 0;
  const active = rows[activeIndex];
  const missingParams = paramPrompt ? requiredMissingParams(paramPrompt.playbook) : [];
  const actions: LauncherAction[] = menu ? ['primary', ...secondaryActions(menu)] : [];
  const panel = !!playbookOutcome || !!scriptOutcome || view === 'note';
  const count = panel || paramPrompt || prompt || confirm ? 1 : menu ? actions.length : rows.length;
  const activeClip = view === 'clipboard' && !menu && !confirm && active?.choice.kind === 'clip' ? active.choice.clip : undefined;
  const previewHeight = activeClip ? 132 : 0;
  const rowHeight = 44;
  const pageSize = 7;
  // Clipboard history leaves room under its rows for the selected entry, shown whole.
  const visibleCount = Math.min(count, view === 'clipboard' ? 5 : pageSize);
  const [shelfHeight, setShelfHeight] = useState(0);
  const eligible = opening.context && !opening.context.incognito ? host.widgets : undefined;
  useWarmLibrary(eligible);
  const widgetHost = !query && !menu && !paramPrompt && !playbookOutcome && !view && !prompt && !confirm && !scriptOutcome ? eligible : undefined;
  const widgetHeight = widgetHost ? shelfHeight : 0;
  // The window takes the list's height once each time the list settles.
  useLayoutEffect(() => {
    const bodyHeight = panel ? 236 : (visibleCount ? 8 + visibleCount * rowHeight : 0) + previewHeight;
    setSize(LAUNCHER_WIDTH, LAUNCHER_FIELD_HEIGHT + Math.max(widgetHeight, bodyHeight + Math.min(widgetHeight, 70)) + (error ? 44 : 0), 'launcher');
  }, [setSize, widgetHeight, visibleCount, panel, previewHeight, error, revision]);
  // Results use fixed row geometry. Keep the selected row in view after keyboard
  // navigation or a provider reorder without scrolling the field or measuring every item.
  useLayoutEffect(() => {
    const box = list.current;
    if (!box) return;
    if (!selected && !menu) {
      box.scrollTop = 0;
    } else if (keyboardSelection.current && box.clientHeight) {
      const top = (menu ? actionIndex : activeIndex) * rowHeight;
      if (top < box.scrollTop) box.scrollTop = top;
      else if (top + rowHeight > box.scrollTop + box.clientHeight - 8)
        box.scrollTop = Math.max(0, top + rowHeight - box.clientHeight + 8);
    }
    setScrollTop(box.scrollTop);
  }, [term, selected, menu, actionIndex, activeIndex, view, viewQuery]);
  // Only the viewport and its neighbors need DOM nodes. The complete ranking
  // remains available to scrolling, keyboard wrapping and assistive technology.
  const first = Math.max(0, Math.min(rows.length - pageSize, Math.floor(scrollTop / rowHeight)) - 2);
  const last = Math.min(rows.length, first + pageSize + 4);
  const visibleIndices = Array.from({length: last - first}, (_, i) => first + i);
  if (active && (activeIndex < first || activeIndex >= last)) visibleIndices.push(activeIndex);
  useEffect(() => {
    const lookup = host.icons;
    if (!visible || menu || !lookup) return;
    const visibleRows = rows.slice(first, last);
    if (active && (activeIndex < first || activeIndex >= last)) visibleRows.push(active);
    const items = visibleRows.flatMap(row => row.choice.kind === 'local' && !row.icon ? [row.choice.item] : [])
      .filter(item => !localIcons.has(item.key) && !pendingIcons.current.has(item.key));
    if (!items.length) return;
    const timer = setTimeout(() => {
      for (const item of items) pendingIcons.current.add(item.key);
      void lookup(items).catch((): Record<string, string> => ({})).then(icons => {
        for (const item of items) pendingIcons.current.delete(item.key);
        setLocalIcons(previous => {
          const next = new Map(previous);
          for (const {key} of items) next.set(key, icons[key] ?? null);
          while (next.size > 512) next.delete(next.keys().next().value!);
          return next;
        });
      });
    }, 40);
    return () => clearTimeout(timer);
  }, [active, activeIndex, first, host, last, localIcons, menu, rows, visible]);

  function openActions() {
    const current = rowsForAction();
    const target = current.find(row => row.id === selected) ?? current[0];
    if (!target || !secondaryActions(target).length) return;
    setMenu(target);
    setActionIndex(0);
    setError('');
    input.current?.focus();
  }
  /** Escape and the back arrow: a step inside a list goes back to the list, a list back to search. */
  function back() {
    if (menu || paramPrompt || playbookOutcome || prompt || confirm || scriptOutcome) {
      setMenu(undefined);
      setParamPrompt(undefined);
      setPlaybookOutcome(undefined);
      setPrompt(undefined);
      setConfirm(undefined);
      leaveScript();
      setScriptOutcome(undefined);
    } else if (view) {
      flushNote();
      setView(undefined);
      setViewQuery('');
      setClips(undefined);
      setNote(undefined);
      setSelected(undefined);
    }
    setError('');
    input.current?.focus();
  }
  /** Saves the note as typed, if anything is unsaved. */
  function flushNote() {
    const text = unsavedNote.current;
    if (text === undefined || !host.power) return;
    unsavedNote.current = undefined;
    const current = ++noteWrite.current;
    void host.power.writeNote(text).catch(cause => {
      if (current !== noteWrite.current || unsavedNote.current !== undefined) return;
      unsavedNote.current = text;
      setError(message(cause));
    });
  }
  /** Lets go of a script still running: it finishes on its own, and Mini is free for the next thing. */
  function leaveScript() {
    if (!isScriptRunning.current) return;
    isScriptRunning.current = false;
    scriptRun.current++;
    lock.current = false;
    setBusy(false);
  }
  function openView(next: MiniView) {
    setView(next);
    setViewQuery('');
    setClips(undefined);
    setMenu(undefined);
    setSelected(undefined);
    setError('');
    if (next !== 'note') requestAnimationFrame(() => input.current?.focus());
  }
  /** One step of Mini's own commands, with the field locked and any failure said under it. */
  async function work(step: () => Promise<unknown>) {
    if (lock.current) return;
    lock.current = true;
    setBusy(true);
    setError('');
    try {
      await step();
    } catch (cause) {
      setError(message(cause));
    } finally {
      lock.current = false;
      setBusy(false);
    }
  }
  /** Hides Mini, giving the app before it back its focus, then pastes there. A paste macOS refused leaves the text copied
   * and says why the next time Mini opens. */
  async function pasteInto(paste: () => Promise<PasteReply>) {
    await finish(true);
    const notice = pasteNotice(await paste());
    if (notice) setError(notice);
  }
  async function executeScript(row: LauncherResult, args: string[]) {
    if (row.choice.kind !== 'script' || !host.power) return;
    const {script} = row.choice;
    setPrompt(undefined);
    setConfirm(undefined);
    setMenu(undefined);
    if (script.mode === 'silent') {
      await work(async () => {
        await finish(true);
        const result = await host.power!.runScript(script.path, args);
        if (!result.ok) setError(t('{1} failed', script.title) + (result.last ? ': ' + result.last : ''));
      });
      return;
    }
    const token = ++scriptRun.current;
    const isCurrent = () => token === scriptRun.current;
    isScriptRunning.current = true;
    lock.current = true;
    setBusy(true);
    setError('');
    setScriptOutcome({row, args, status: 'running'});
    try {
      const result = await host.power.runScript(script.path, args);
      if (!isCurrent()) return;
      if (result.ok && script.mode === 'compact' && !result.last) {
        setScriptOutcome(undefined);
        await finish(true);
        return;
      }
      setScriptOutcome({row, args, status: 'done', run: result});
    } catch (cause) {
      if (isCurrent()) setScriptOutcome({row, args, status: 'done', error: message(cause)});
    } finally {
      if (isCurrent()) {
        isScriptRunning.current = false;
        lock.current = false;
        setBusy(false);
      }
    }
  }
  /** Mini's own rows: lists, quicklinks, snippets, AI, system and script commands, and copied entries. `values` are what
   * the row asked for before it runs; `confirmed`, that its question was answered. */
  async function runPower(row: LauncherResult, action: LauncherAction, {confirmed = false, values}: {confirmed?: boolean; values?: string[]} = {}) {
    const {choice} = row;
    const power = host.power;
    if (!power) return;
    const askFor = (specs: {placeholder: string; optional: boolean; secure: boolean}[]) => {
      setPrompt({row, specs, index: 0, values: specs.map(() => '')});
      setConfirm(undefined);
      setMenu(undefined);
      setError('');
      requestAnimationFrame(() => input.current?.focus());
    };
    const check = (question: string) => {
      setConfirm({row, action, question});
      setMenu(undefined);
      setError('');
    };
    switch (choice.kind) {
      case 'view':
        openView(choice.view);
        return;
      case 'manage':
        if (row.id.startsWith('empty:') && !row.verb) return;
        await work(async () => {
          await power.openSettings();
          await finish(false);
        });
        return;
      case 'quicklink': {
        if (action === 'primary' && !choice.argument && !values && takesArgument(choice.link)) return askFor([{placeholder: t('Search {1}', choice.link.name), optional: false, secure: false}]);
        const link = values ? {...row, choice: {...choice, argument: values[0] ?? ''}} : row;
        await work(async () => {
          await host.run(link, action);
          recordChoice(row);
          await finish(action === 'copy-url');
        });
        return;
      }
      case 'system': {
        const {confirm: question} = systemCommand(choice.command);
        if (question && !confirmed) return check(question);
        await work(async () => {
          recordChoice(row);
          await finish(true);
          await host.run(row, 'primary');
        });
        return;
      }
      case 'script': {
        const {script} = choice;
        if (script.needsConfirmation && !confirmed) return check(t('Run {1}?', script.title));
        if (script.arguments.length && !values) return askFor(script.arguments.map(spec => ({placeholder: spec.placeholder, optional: spec.optional, secure: spec.secure})));
        recordChoice(row);
        await executeScript(row, values ?? []);
        return;
      }
      case 'ai': {
        let input = values?.[0] ?? '';
        if (!values) await work(async () => {
          const selection = invokingApp && !invokingApp.bundleId.startsWith('dev.aux.') ? await power.selection(invokingApp.bundleId).catch(() => ({selectedText: ''})) : undefined;
          input = selection?.selectedText?.trim() || (await power.lastCopied()).trim();
        });
        if (!input.trim()) return askFor([{placeholder: t('Text for {1}', choice.command.name), optional: false, secure: false}]);
        recordChoice(row);
        setPrompt(undefined);
        ask(aiPrompt(choice.command, input));
        return;
      }
      case 'selection':
        await work(async () => {
          const selection = await power.selection(choice.app.bundleId);
          const selected = selection.selectedText?.trim();
          if (selected) return compose(quoted(selected));
          throw new Error(selection.needsAccessibility
            ? t('To read what’s selected, allow Aux in System Settings › Privacy & Security › Accessibility.')
            : t('Nothing is selected in {1}.', choice.app.name));
        });
        return;
      case 'snippet': {
        await work(async () => {
          const text = expandSnippet(choice.snippet.text, {clipboard: usesClipboard(choice.snippet.text) ? await power.lastCopied() : ''});
          recordChoice(row);
          if (action === 'copy') {
            await power.pasteText(text, false);
            await finish(true);
          } else await pasteInto(() => power.pasteText(text));
        });
        return;
      }
      case 'clip': {
        const {clip} = choice;
        if (action === 'clear' && !confirmed) return check(t('Delete every entry in your clipboard history? Pinned entries stay.'));
        await work(async () => {
          switch (action) {
            case 'primary': return pasteInto(() => power.pasteClip(clip.id));
            case 'copy':
              await power.copyClip(clip.id);
              return finish(true);
            case 'ask-about':
              if (clip.kind === 'image') return compose('', [await power.clipImage(clip.id)]);
              if (clip.kind === 'files') return compose((clip.files ?? []).join('\n') + '\n\n');
              return compose(quoted((await power.clipDetail(clip.id)).text));
            case 'pin':
            case 'unpin':
              await power.pinClip(clip.id, action === 'pin');
              break;
            case 'delete':
              await power.removeClip(clip.id);
              break;
            case 'clear':
              await power.clearClips();
              break;
          }
          setMenu(undefined);
          setConfirm(undefined);
          setClipsRevision(value => value + 1);
          input.current?.focus();
        });
        return;
      }
    }
  }
  /** The prompt's next field, or the row it was for once every field is filled. */
  async function submitPrompt() {
    if (!prompt) return;
    const spec = prompt.specs[prompt.index]!;
    if (!spec.optional && !prompt.values[prompt.index]!.trim()) {
      setError(t('Enter {1}', spec.placeholder));
      return;
    }
    if (prompt.index + 1 < prompt.specs.length) {
      setPrompt({...prompt, index: prompt.index + 1});
      setError('');
      return;
    }
    await runPower(prompt.row, 'primary', {confirmed: true, values: prompt.values});
  }
  async function executePlaybook(playbook: CompiledPlaybook, params?: Record<string, string | number | boolean>) {
    lock.current = true;
    setBusy(true);
    setError('');
    setParamPrompt(undefined);
    setMenu(undefined);
    const submittedParams = params ? {...params} : undefined;
    setPlaybookOutcome({playbook, ...(submittedParams ? {params: submittedParams} : {}), status: 'running'});
    try {
      const result = host.runPlaybook
        ? await host.runPlaybook(playbook.id, submittedParams)
        : ((await host.run({id: 'playbook:' + playbook.id, title: playbook.name, verb: t('Run'), choice: {kind: 'playbook', playbook}}, 'primary')) as PlaybookRunResult | undefined);
      setPlaybookOutcome({playbook, ...(submittedParams ? {params: submittedParams} : {}), status: 'done', result});
    } catch (err) {
      setPlaybookOutcome({playbook, ...(submittedParams ? {params: submittedParams} : {}), status: 'done', error: message(err)});
    } finally {
      lock.current = false;
      setBusy(false);
    }
  }
  async function submitParamPrompt() {
    if (!paramPrompt || lock.current) return;
    const missing = requiredMissingParams(paramPrompt.playbook);
    const specs = paramPrompt.value.includes('=')
      ? [...missing, ...(paramPrompt.playbook.params ?? []).filter(param => !missing.includes(param))]
      : missing;
    const parsed = parseInlineParamInput(paramPrompt.value, specs);
    const stillMissing = missing.filter(param => parsed[param.name] === undefined || parsed[param.name] === '');
    if (stillMissing.length > 0) {
      setError(t('Enter {1}', stillMissing.map(param => param.label).join(', ')));
      return;
    }
    await executePlaybook(paramPrompt.playbook, parsed);
  }
  function featuresFor(row: LauncherResult) {
    const kind = row.choice.kind === 'local' ? row.choice.item.kind : row.choice.kind === 'browser' ? row.choice.item.kind : 'aux-ask-query';
    const item = {id: row.id, kind, title: row.title, subtitle: row.detail, url: row.choice.kind === 'browser' && 'url' in row.choice.item ? row.choice.item.url : undefined};
    return candidateFeatures({
      item,
      preparedQuery: prepareQuery(term),
      surface: 'mini',
      ledger: opening.ledger,
      semanticScores: currentLearning?.query === term ? currentLearning.semanticScores : undefined,
      intentProbs: currentLearning?.query === term && currentLearning.signals.available ? currentLearning.signals.intentProbs : undefined,
      invokingApp: opening.context?.invokingApp,
      now: Date.now(),
    });
  }

  function recordChoice(row: LauncherResult, displaced?: LauncherResult) {
    const context = opening.context;
    // A row chosen before anything was typed, or in one of Mini's lists, teaches the ranking nothing about a query.
    if (!context || context.incognito || !term || view) return;
    const spaceId = context.organization?.activeSpaceId ?? 'default';
    const comparison = displaced && row.id !== displaced.id
      ? {winner: featuresFor(row), displaced: featuresFor(displaced), surface: 'mini' as const}
      : undefined;
    void host.recordCommit?.(row.id, term, spaceId, false, comparison).catch(() => {});
  }

  async function startLive(fromResult = false) {
    if (!slipstream || lock.current) return;
    lock.current = true;
    setBusy(true);
    setError('');
    try {
      await slipstream();
      await finish(true);
      if (fromResult) {
        setQuery('');
        setSelected(undefined);
      }
    } catch (cause) {
      setError(message(cause));
    } finally {
      lock.current = false;
      setBusy(false);
    }
  }

  async function run(row: LauncherResult, action: LauncherAction, displaced?: LauncherResult) {
    if (lock.current) return;
    if (row.choice.kind === 'slipstream') return startLive(true);
    if (POWER_KINDS.has(row.choice.kind)) return runPower(row, action);
    if (row.choice.kind === 'playbook') {
      if (requiredMissingParams(row.choice.playbook).length > 0) {
        setParamPrompt({playbook: row.choice.playbook, value: ''});
        setError('');
        requestAnimationFrame(() => input.current?.focus());
        return;
      }
      await executePlaybook(row.choice.playbook);
      return;
    }
    lock.current = true;
    setBusy(true);
    setError('');
    try {
      const choice = row.choice;
      if (choice.kind === 'resume') {
        resume();
        return;
      }
      if (choice.kind === 'ask') {
        // A slash command runs in the composer, which knows the person's commands, as every Mini send did before.
        if (term && !term.startsWith('/')) {
          recordChoice(row, displaced);
          ask(query);
        }
        else compose(query);
        return;
      }
      if (choice.kind === 'local' && action === 'attach') {
        compose('', [await host.file(choice.item)]);
        return;
      }
      await host.run(row, action);
      if (action === 'primary' || action === 'copy-url') recordChoice(row, displaced ?? (rows[0] && rows[0] !== row ? rows[0] : undefined));
      const copied = action === 'copy-url' || action === 'copy-path' || (choice.kind === 'browser' && choice.item.kind === 'aux-answer');
      await finish(copied);
      if (
        choice.kind === 'browser' &&
        choice.context &&
        !copied &&
        ['open-tab', 'aux-logical-tab', 'aux-space', 'aux-settings', 'bookmark', 'history', 'aux-navigate'].includes(choice.item.kind)
      )
        await host.focus(choice.context.windowId);
      setQuery('');
      setSelected(undefined);
      setMenu(undefined);
    } catch (err) {
      setError(message(err));
    } finally {
      lock.current = false;
      setBusy(false);
    }
  }
  const actionLabel = (action: LauncherAction) => (action === 'primary' ? menu!.verb : actionTitles()[action]);
  const promptSpec = prompt?.specs[prompt.index];
  const fieldLabel = playbookOutcome ? playbookOutcome.playbook.name : scriptOutcome ? scriptOutcome.row.title : confirm ? confirm.question
    : promptSpec ? (prompt!.specs.length > 1 ? promptSpec.placeholder + ' (' + (prompt!.index + 1) + '/' + prompt!.specs.length + ')' : promptSpec.placeholder)
    : paramPrompt ? t('Enter {1}', missingParams.map(param => param.label).join(', '))
    : view ? viewPlaceholder(view) : t('Search or ask Aux');
  return (
    <div
      className="mini-launcher"
      onKeyUp={event => { if (event.key === 'Meta') setShowShortcuts(false); }}
      onBlur={() => setShowShortcuts(false)}
      onKeyDown={event => {
        if (event.key === 'Escape' && (menu || paramPrompt || playbookOutcome || view || prompt || confirm || scriptOutcome) && !event.nativeEvent.isComposing && !composing.current) {
          event.preventDefault();
          event.stopPropagation();
          back();
        }
      }}
      onDragOver={event => {
        if (event.dataTransfer.types.includes('Files')) event.preventDefault();
      }}
      onDrop={event => {
        if (!event.dataTransfer.types.includes('Files')) return;
        event.preventDefault();
        const {files, hasFolder} = droppedFiles(event.dataTransfer);
        compose(query, files, hasFolder ? FOLDER_DROP_NOTICE : undefined);
      }}
    >
      <div className="mini-launcher__field">
        {menu || paramPrompt || playbookOutcome || view || prompt || confirm || scriptOutcome ? (
          <button type="button" aria-label={t('Back')} onClick={back}>
            <ArrowLeft />
          </button>
        ) : (
          <Search aria-hidden />
        )}
        <input
          ref={input}
          autoFocus
          inert={view === 'note'}
          aria-hidden={view === 'note' || undefined}
          role="combobox"
          aria-autocomplete={panel ? undefined : 'list'}
          aria-keyshortcuts={panel ? undefined : 'Meta+k Meta+Enter PageUp PageDown'}
          aria-expanded={!panel && count > 0}
          aria-controls={panel ? undefined : 'mini-results'}
          aria-activedescendant={panel ? undefined : confirm ? optionId('confirm') : prompt ? optionId('prompt-submit') : paramPrompt ? optionId('playbook-submit') : menu ? optionId('action-' + actionIndex) : active && optionId(active.id)}
          aria-label={fieldLabel}
          placeholder={fieldLabel}
          spellCheck={false}
          type={promptSpec?.secure ? 'password' : 'text'}
          value={scriptOutcome ? scriptOutcome.row.title : playbookOutcome ? playbookOutcome.playbook.name : confirm ? confirm.row.title : prompt ? prompt.values[prompt.index] : paramPrompt ? paramPrompt.value : menu ? menu.title : view === 'note' ? t('Scratch Note') : view ? viewQuery : query}
          readOnly={!!menu || !!playbookOutcome || !!scriptOutcome || !!confirm || view === 'note' || busy}
          onChange={event => {
            if (prompt) {
              setPrompt({...prompt, values: prompt.values.map((value, index) => index === prompt.index ? event.target.value : value)});
              setError('');
              return;
            }
            if (view) {
              setViewQuery(event.target.value);
              setSelected(undefined);
              setError('');
              return;
            }
            if (paramPrompt) {
              setParamPrompt({...paramPrompt, value: event.target.value});
              setError('');
              return;
            }
            setQuery(event.target.value);
            setAskLead(undefined);
            setSelected(undefined);
            setError('');
          }}
          onCompositionStart={() => {
            composing.current = true;
          }}
          onCompositionEnd={() => {
            composing.current = false;
          }}
          onKeyDown={event => {
            if (event.nativeEvent.isComposing || composing.current) return;
            if (view === 'note' && (event.key === 'ArrowDown' || event.key === 'Enter' || event.key === 'Tab')) {
              event.preventDefault();
              noteArea.current?.focus();
              return;
            }
            if (confirm || prompt) {
              if (event.key === 'Enter' || (prompt && event.key === 'Tab' && !event.shiftKey)) {
                event.preventDefault();
                if (event.repeat) return;
                if (confirm) void runPower(confirm.row, confirm.action, {confirmed: true});
                else void submitPrompt();
              } else if (prompt && event.key === 'Tab' && event.shiftKey && prompt.index > 0) {
                event.preventDefault();
                setPrompt({...prompt, index: prompt.index - 1});
              }
              return;
            }
            if (scriptOutcome) return;
            // In clipboard history: ⌘⇧P pins the selected entry or unpins it, ⌃X deletes it.
            if (view === 'clipboard' && !menu && !busy && active?.choice.kind === 'clip') {
              const pin = event.metaKey && event.shiftKey && !event.altKey && !event.ctrlKey && event.key.toLowerCase() === 'p';
              const remove = event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey && event.key.toLowerCase() === 'x';
              if (pin || remove) {
                event.preventDefault();
                if (!event.repeat) void runPower(active, remove ? 'delete' : active.choice.clip.pinned ? 'unpin' : 'pin');
                return;
              }
            }
            if (!menu && !paramPrompt && !playbookOutcome && !busy && event.metaKey && !event.altKey && !event.ctrlKey) {
              if (event.key === 'Meta') setShowShortcuts(true);
              if (!event.shiftKey && /^[1-9]$/.test(event.key)) {
                event.preventDefault();
                if (event.repeat) return;
                const current = rowsForAction();
                const target = current[Number(event.key) - 1];
                if (target) void run(target, 'primary', current[0] === target ? undefined : current[0]);
                return;
              }
              const copy = event.shiftKey && event.key.toLowerCase() === 'c';
              if (copy || (!event.shiftKey && event.key.toLowerCase() === 'r')) {
                const current = rowsForAction();
                const target = current.find(row => row.id === selected) ?? current[0];
                const action = target && secondaryActions(target).find(key => copy ? key === 'copy-url' || key === 'copy-path' || key === 'copy' : key === 'reveal');
                if (target && action) {
                  event.preventDefault();
                  if (!event.repeat) void run(target, action);
                  return;
                }
              }
            }
            if (slipstream && event.metaKey && event.shiftKey && !event.ctrlKey && !event.altKey && event.key.toLowerCase() === 'l' && !menu && !paramPrompt && !playbookOutcome && !view) {
              event.preventDefault();
              if (!event.repeat && !busy) void startLive();
              return;
            }
            if (event.key.toLowerCase() === 'k' && event.metaKey && !event.altKey && !event.ctrlKey && !event.shiftKey && !paramPrompt && !playbookOutcome) {
              event.preventDefault();
              if (!event.repeat && !busy) menu ? back() : openActions();
              return;
            }
            if (!menu && !paramPrompt && !playbookOutcome && !busy && !event.altKey && !event.ctrlKey && !event.shiftKey) {
              if (event.metaKey && event.key === 'Enter' && term && !view) {
                event.preventDefault();
                if (event.repeat) return;
                const current = rowsForAction();
                const question = current.find(row => row.choice.kind === 'ask');
                if (question) void run(question, 'primary', question === current[0] ? undefined : current[0]);
                else compose(query);
                return;
              }
              if (event.key === 'PageDown' || event.key === 'PageUp') {
                const current = rowsForAction();
                if (!current.length) return;
                event.preventDefault();
                const at = Math.max(0, current.findIndex(row => row.id === selected));
                const delta = event.key === 'PageDown' ? pageSize : -pageSize;
                keyboardSelection.current = true;
                setSelected(current[Math.max(0, Math.min(current.length - 1, at + delta))]!.id);
                return;
              }
            }
            if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
              const current = rowsForAction();
              const total = menu ? actions.length : current.length;
              if (!total) return;
              event.preventDefault();
              keyboardSelection.current = true;
              const delta = event.key === 'ArrowDown' ? 1 : -1;
              if (menu) setActionIndex((actionIndex + delta + total) % total);
              else {
                const index = Math.max(0, current.findIndex(row => row.id === selected));
                setSelected(current[(index + delta + total) % total]!.id);
              }
            } else if (event.key === 'Tab') {
              if (event.shiftKey || event.altKey || event.ctrlKey || event.metaKey || event.repeat || menu || !term || view) return;
              const current = rowsForAction();
              const askRow = current.find(row => row.choice.kind === 'ask');
              if (!askRow || current.length < 2 || primaryResultPriority(current[0])) return;
              event.preventDefault();
              const leading = current[0] === askRow;
              setAskLead(!leading);
              setSelected(undefined);
              const context = opening.context;
              if (context && !context.incognito) void host.recordTabOverride?.(leading ? 'to-search' : 'to-ask', context.organization?.activeSpaceId ?? 'default', false).catch(() => {});
            } else if (event.key === 'Enter') {
              event.preventDefault();
              if (event.repeat) return;
              if (paramPrompt) void submitParamPrompt();
              else if (menu) void run(menu, actions[actionIndex]!);
              else {
                const current = rowsForAction();
                const target = current.find(row => row.id === selected) ?? current[0];
                if (target) void run(target, 'primary', current[0] === target ? undefined : current[0]);
                // In one of Mini's lists, Return with nothing listed (still loading, or no match) does nothing.
                else if (!view) compose(query);
              }
            }
          }}
        />
        <div className="mini-launcher__controls">
          {!menu && !paramPrompt && !playbookOutcome && !term && !view && slipstream && (
            <button type="button" aria-label={t('Start Slipstream by Aux')} title={t('Start Slipstream by Aux') + ' (⇧⌘L)'} aria-keyshortcuts="Meta+Shift+l" disabled={busy} onClick={() => void startLive()}>
              <SlipstreamMark />
            </button>
          )}
          {!menu && !paramPrompt && !playbookOutcome && !term && !view && selectScreen && (
            <button type="button" title={t('Ask about this…')} aria-label={t('Ask about this…')} onClick={selectScreen}><Scan aria-hidden /></button>
          )}
          {!menu && !paramPrompt && !playbookOutcome && !prompt && !confirm && !scriptOutcome && (term || !selectScreen || view) && active && secondaryActions(active).length > 0 && (
            <ActionsButton onPress={openActions} />
          )}
        </div>
      </div>
      {widgetHost && <Suspense fallback={<ShelfPlaceholder surface="mini" onHeight={setShelfHeight} />}>
        <WidgetShelf host={widgetHost} surface="mini" spaceId={opening.context?.organization?.activeSpaceId} ask={compose} onHeight={setShelfHeight}/>
      </Suspense>}
      <div
        ref={list}
        onScroll={event => setScrollTop(event.currentTarget.scrollTop)}
        id="mini-results"
        role={panel ? 'group' : 'listbox'}
        aria-label={playbookOutcome || scriptOutcome ? t('Output') : menu ? t('Actions') : view ? viewPlaceholder(view) : t('Results')}
        className="mini-launcher__results"
        aria-hidden={!count}
      >
        {scriptOutcome ? (
          <ScriptOutcome outcome={scriptOutcome} onCopy={payload => {
            void navigator.clipboard?.writeText(payload);
            setScriptOutcome(prior => prior && {...prior, copied: true});
          }} onAsk={payload => compose(quoted(payload))} onRerun={() => void executeScript(scriptOutcome.row, scriptOutcome.args)} />
        ) : view === 'note' ? (
          <textarea
            ref={noteArea}
            className="mini-launcher__note"
            aria-label={t('Scratch Note')}
            aria-keyshortcuts="Meta+Enter"
            placeholder={t('Jot something down. It stays here until you clear it.')}
            value={note ?? ''}
            disabled={note === undefined}
            spellCheck
            onChange={event => ((unsavedNote.current = event.target.value), setNote(event.target.value))}
            onKeyDown={event => {
              if (event.nativeEvent.isComposing) return;
              if (event.key === 'Escape') {
                event.preventDefault();
                event.stopPropagation();
                back();
              } else if (event.key === 'Enter' && event.metaKey && note?.trim()) {
                event.preventDefault();
                compose(note);
              }
            }}
          />
        ) : confirm ? (
          <div role="option" id={optionId('confirm')} aria-selected className="mini-launcher__confirm" onMouseDown={e => e.preventDefault()} onClick={() => void runPower(confirm.row, confirm.action, {confirmed: true})}>
            <AlertCircle aria-hidden />
            <span className="mini-launcher__caption">
              <strong>{confirm.question}</strong>
              <small>{t('Press Return to go ahead, or Escape to go back')}</small>
            </span>
            <span className="mini-launcher__primary"><small>{confirm.action === 'clear' ? t('Delete') : confirm.row.verb}</small><ReturnCue /></span>
          </div>
        ) : prompt ? (
          <div role="option" id={optionId('prompt-submit')} aria-selected onMouseDown={e => e.preventDefault()} onClick={() => void submitPrompt()}>
            <ResultIcon row={prompt.row} source={prompt.row.icon} />
            <span className="mini-launcher__caption">
              <strong>{prompt.row.choice.kind === 'quicklink' && prompt.values[0]?.trim() ? quicklinkAddress(prompt.row.choice.link, prompt.values[0]) : prompt.row.title}</strong>
              <small>{prompt.specs.length > 1 ? t('{1} of {2} · Tab for the next', prompt.index + 1, prompt.specs.length) : promptSpec!.optional ? t('Optional') : promptSpec!.placeholder}</small>
            </span>
            <span className="mini-launcher__primary"><small>{prompt.index + 1 < prompt.specs.length ? t('Next') : prompt.row.verb}</small><ReturnCue /></span>
          </div>
        ) : playbookOutcome ? (
          <div className="mini-launcher__outcome" role="status" aria-live="polite">
            <div className="mini-launcher__outcome-head">
              {playbookOutcome.status === 'running' ? (
                <Loader2 className="mini-launcher__spin" aria-hidden />
              ) : playbookOutcome.error || playbookOutcome.result?.ok === false ? (
                <AlertCircle className="mini-launcher__outcome-fail" aria-hidden />
              ) : (
                <CheckCircle2 className="mini-launcher__outcome-ok" aria-hidden />
              )}
              <span className="mini-launcher__outcome-title">
                {playbookOutcome.status === 'running'
                  ? t('Running {1}…', playbookOutcome.playbook.name)
                  : playbookOutcome.error || playbookOutcome.result?.ok === false
                    ? t('Failed') + (playbookOutcome.result?.durationMs ? ` · ${(playbookOutcome.result.durationMs / 1000).toFixed(1)}s` : '')
                    : t('Completed') + (playbookOutcome.result?.durationMs ? ` · ${(playbookOutcome.result.durationMs / 1000).toFixed(1)}s · $0` : ' · $0')}
              </span>
            </div>
            {playbookOutcome.status === 'done' && (
              <div className="mini-launcher__outcome-body">
                {playbookOutcome.error || playbookOutcome.result?.error ? (
                  <p className="mini-launcher__outcome-error">{playbookOutcome.error || playbookOutcome.result?.error}</p>
                ) : null}
                {playbookOutcome.result?.output?.text ? (
                  <pre className="mini-launcher__outcome-text">{playbookOutcome.result.output.text}</pre>
                ) : playbookOutcome.result?.output?.title || playbookOutcome.result?.output?.url ? (
                  <p className="mini-launcher__outcome-meta">
                    {playbookOutcome.result.output.title || playbookOutcome.result.output.url}
                  </p>
                ) : !playbookOutcome.error && !playbookOutcome.result?.error ? (
                  <p className="mini-launcher__outcome-meta">
                    {t(
                      '{1} of {2} steps completed',
                      playbookOutcome.result?.steps?.filter(step => step.status === 'ok' || step.status === 'healed').length ?? playbookOutcome.playbook.steps.length,
                      playbookOutcome.result?.steps?.length ?? playbookOutcome.playbook.steps.length,
                    )}
                  </p>
                ) : null}
              </div>
            )}
            {playbookOutcome.status === 'done' && (
              <div className="mini-launcher__outcome-actions">
                {(playbookOutcome.result?.output?.text || playbookOutcome.result?.output?.url || playbookOutcome.result?.error || playbookOutcome.error) && (
                  <button
                    type="button"
                    className="kit-button kit-button--outline kit-button--xs"
                    onClick={() => {
                      const payload = playbookOutcome.result?.output?.text || playbookOutcome.result?.output?.url || playbookOutcome.result?.error || playbookOutcome.error || '';
                      void navigator.clipboard?.writeText(payload);
                      setPlaybookOutcome(prev => (prev ? {...prev, copied: true} : prev));
                    }}
                  >
                    <Copy size={13} aria-hidden />
                    {playbookOutcome.copied ? t('Copied') : t('Copy output')}
                  </button>
                )}
                {playbookOutcome.result?.output?.url && (
                  <button
                    type="button"
                    className="kit-button kit-button--outline kit-button--xs"
                    onClick={() => {
                      const url = playbookOutcome.result?.output?.url;
                      if (!url) return;
                      window.open(url, '_blank', 'noopener');
                      void finish(false);
                    }}
                  >
                    <ExternalLink size={13} aria-hidden />
                    {t('Open page')}
                  </button>
                )}
                <button
                  type="button"
                  className="kit-button kit-button--ghost kit-button--xs"
                  onClick={() => void executePlaybook(playbookOutcome.playbook, playbookOutcome.params)}
                >
                  <RotateCw size={13} aria-hidden />
                  {t('Run again')}
                </button>
              </div>
            )}
          </div>
        ) : paramPrompt ? (
          <div
            role="option"
            id={optionId('playbook-submit')}
            aria-selected
            onMouseDown={e => e.preventDefault()}
            onClick={() => void submitParamPrompt()}
          >
            <Zap aria-hidden />
            <span className="mini-launcher__caption">
              <strong>{t('Run {1}', paramPrompt.playbook.name)}</strong>
              <small>{t('{1} · $0 deterministic run', missingParams.map(param => `${param.name}=…`).join(' '))}</small>
            </span>
            <span className="mini-launcher__primary">
              <small>{t('Run')}</small>
              <ReturnCue />
            </span>
          </div>
        ) : menu
          ? actions.map((action, index) => {
              const Icon = actionIcons[action];
              return (
                <div
                  key={action}
                  role="option"
                  id={optionId('action-' + index)}
                  aria-selected={index === actionIndex}
                  onPointerMove={() => { keyboardSelection.current = false; setActionIndex(index); }}
                  onMouseDown={e => e.preventDefault()}
                  onClick={() => void run(menu, action)}
                >
                  <Icon aria-hidden />
                  <span className="mini-launcher__caption">
                    <strong>{actionLabel(action)}</strong>
                  </span>
                  {actionKeys[action] && <Keycaps keys={chordKeys(actionKeys[action]!)} hasTip={false} />}
                  {index === actionIndex && <ReturnCue />}
                </div>
              );
            })
          : <div className="mini-launcher__window" style={{height: rows.length * rowHeight}}>
            {active && <Highlight top={activeIndex * rowHeight} />}
            {visibleIndices.map(index => {
              const row = rows[index]!;
              const icon = row.icon ?? (row.choice.kind === 'local' ? localIcons.get(row.choice.item.key) ?? undefined : undefined);
              return (
                // Each place in the list keeps its row node from one settled list to the next: a row's words change in
                // place, and nothing slides or fades between ranks.
                <div
                  key={index}
                  className="mini-launcher__row"
                  style={{transform: 'translateY(' + index * rowHeight + 'px)'}}
                  aria-posinset={index + 1}
                  aria-keyshortcuts={index < 9 ? 'Meta+' + (index + 1) : undefined}
                  aria-setsize={rows.length}
                  id={optionId(row.id)}
                  role="option"
                  aria-selected={row.id === active?.id}
                  title={row.choice.kind === 'local' ? row.choice.item.path : row.detail || row.title}
                  onPointerMove={event => {
                    // A list that settles under a still pointer selects nothing: only real movement counts.
                    if (!event.movementX && !event.movementY) return;
                    keyboardSelection.current = false;
                    setSelected(row.id);
                  }}
                  onMouseDown={e => e.preventDefault()}
                  onClick={() => {
                    const target = isSettled ? row : rowsForAction().find(item => item.id === row.id);
                    if (target) void run(target, 'primary');
                  }}
                >
                  <ResultIcon row={row} source={icon} />
                  <span className="mini-launcher__caption">
                    <strong>{row.title}</strong>
                    {row.detail && <small>{row.detail}</small>}
                  </span>
                  {showShortcuts && index < 9 ? (
                    <Keycaps keys={chordKeys('Command+' + (index + 1))} hasTip={false} />
                  ) : row.id === active?.id ? (
                    <span className="mini-launcher__primary">
                      <small>{row.verb}</small>
                      <ReturnCue />
                    </span>
                  ) : row.choice.kind === 'ask' && term ? (
                    <Keycaps keys={chordKeys('Command+Enter')} hasTip={false} />
                  ) : row.kind && <small className="mini-launcher__kind">{row.kind}</small>}
                </div>
              );
            })}
          </div>}
      </div>
      {activeClip && host.power && <ClipPreview key={activeClip.id} clip={activeClip} power={host.power} />}
      {error && (
        <div role="alert" className="mini-launcher__error" title={error}>
          {error}
        </div>
      )}
    </div>
  );
}
