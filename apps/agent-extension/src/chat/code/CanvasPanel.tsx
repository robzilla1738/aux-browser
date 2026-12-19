// The chat's Canvas in the side panel: its artifacts drawn offline in the visual frame page, their source edited and
// saved as new versions, their history compared and reverted, and the agent's updates followed live (canvas.ts).
import {LoadingRows} from '../LoadingRows.tsx';
import {getFiletypeFromFileName, parsePatchFiles, type FileDiffMetadata, type SupportedLanguages} from '@pierre/diffs';
import dayjs from 'dayjs';
import relativeTime from 'dayjs/plugin/relativeTime.js';
import {Check, CircleAlert, Copy, GitCompare, History, Plus, X} from 'lucide-react';
import {Component, lazy, Suspense, useCallback, useEffect, useEffectEvent, useId, useMemo, useRef, useState, type KeyboardEvent, type ReactNode} from 'react';
import type {AppEnv} from '../../app/env.ts';
import {useMenuBounds} from '../../kit/use-menu-bounds.ts';
import {useTooltip} from '../../kit/Tooltip.tsx';
import {Select} from '../../settings/kit/Kit.tsx';
import {plainMessage} from '../../settings/toasts.ts';
import {t} from '../../strings/t.ts';
import type {Chat} from '../session/store.ts';
import {FRAME_PAGE} from '../visual/VisualBlock.tsx';
import {contextChanged, DOCUMENT_MESSAGE, linkToOpen, themeVariables, type Scheme} from '../visual/visual.ts';
import {buildCanvasDocument, CANVAS_EVENT, canvasError, canvasList, canvasUpdated, type CanvasDiff, type CanvasKind, type CanvasSummary, type CanvasVersions, type CanvasView} from './canvas.ts';
import {diffLanguage} from './languages.ts';
import {CodeEmpty, focusMainComposer, LineCounts, PatchLines} from './parts.tsx';
import {usePageScheme} from './pierre-worker.ts';

dayjs.extend(relativeTime);

const DiffRenderer = lazy(() => import('./DiffRenderer.tsx'));

/** Two panes need the Canvas this wide. */
export const SPLIT_WIDTH = 600;
const PREVIEW_SETTLE_MS = 350;
const KIND_WORDS: Record<CanvasKind, string> = {html: t('HTML'), svg: t('SVG'), markdown: t('Markdown'), react: t('React')};
const EXTENSIONS: Record<CanvasKind, string> = {html: 'html', svg: 'svg', markdown: 'md', react: 'tsx'};
type Mode = 'preview' | 'code' | 'split';
const MODES: readonly {mode: Mode; label: string}[] = [{mode: 'preview', label: t('Preview')}, {mode: 'code', label: t('Code')}, {mode: 'split', label: t('Split')}];

export type CanvasEnv = Pick<AppEnv, 'accountId' | 'daemon' | 'subscribe' | 'copy' | 'toaster' | 'open'>;

/** The page's scheme and Aux's tokens as colours a document can use, settled through a probe (as a visual's are). */
function themeOf(element: Element): {variables: Record<string, string>; scheme: Scheme} {
  const declared = getComputedStyle(element).colorScheme;
  const scheme: Scheme = declared === 'dark' || declared === 'light' ? declared : matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  const probe = element.ownerDocument.createElement('span');
  probe.style.display = 'none';
  element.append(probe);
  const style = getComputedStyle(element);
  const variables = themeVariables(token => {
    const value = style.getPropertyValue(token).trim();
    if (!value || token === '--aux-radius-base' || token === '--aux-font' || token === '--aux-font-mono') return value;
    probe.style.color = `var(${token})`;
    return getComputedStyle(probe).color;
  }, scheme);
  probe.remove();
  return {variables, scheme};
}

/** One document in the frame page, which takes one: a new document is a new frame. Its errors and links come back. */
function CanvasFrame({html, title, onError, onLink}: {html: string; title: string; onError(message: string): void; onLink(url: string): void}) {
  const frame = useRef<HTMLIFrameElement>(null);
  const [scheme, setScheme] = useState<Scheme>('light');
  const heard = useEffectEvent((data: unknown) => {
    const error = canvasError(data);
    if (error !== undefined) return onError(error);
    const url = linkToOpen(data);
    // Only a link the person just pressed in this preview: a script cannot open one by itself.
    const hasActed = (navigator as {userActivation?: {isActive: boolean}}).userActivation?.isActive !== false;
    if (url && document.activeElement === frame.current && hasActed) onLink(url);
  });
  useEffect(() => {
    const element = frame.current!;
    const fromFrame = (event: MessageEvent) => event.source === element.contentWindow && heard(event.data);
    window.addEventListener('message', fromFrame);
    const tellTheme = () => {
      const {variables, scheme: now} = themeOf(element.parentElement!);
      setScheme(now);
      element.contentWindow?.postMessage(contextChanged(variables, now), '*');
    };
    const watcher = new MutationObserver(tellTheme);
    watcher.observe(document.documentElement, {attributes: true, attributeFilter: ['class', 'style', 'data-aux-scheme', 'data-aux-glass']});
    return () => (window.removeEventListener('message', fromFrame), watcher.disconnect());
  }, []);
  const post = () => {
    const element = frame.current!;
    const {variables, scheme: now} = themeOf(element.parentElement!);
    element.contentWindow?.postMessage({type: DOCUMENT_MESSAGE, html}, '*');
    element.contentWindow?.postMessage(contextChanged(variables, now), '*');
    setScheme(now);
  };
  return <iframe ref={frame} className="code-canvas__frame" src={FRAME_PAGE} title={title} sandbox="allow-scripts allow-forms" style={{colorScheme: scheme}} onLoad={post} />;
}

/** An icon button named by the kit's tooltip. */
function IconButton({label, onClick, isPressed, isDisabled, children}: {label: string; onClick(): void; isPressed?: boolean; isDisabled?: boolean; children: ReactNode}) {
  const tooltip = useTooltip(label);
  return (
    <>
      <button type="button" className="kit-button kit-button--ghost kit-button--icon-sm code-canvas__icon" aria-label={label} aria-pressed={isPressed} disabled={isDisabled} onClick={onClick} {...tooltip.trigger}>{children}</button>
      {tooltip.tip}
    </>
  );
}

/** The artifact's versions in an opaque popover: each opens that version; Compare shows what the viewed one changed. */
function VersionHistory({load, viewing, onPick, onCompare}: {load(): Promise<CanvasVersions | undefined>; viewing: number; onPick(version: number): void; onCompare(version: number): void}) {
  const id = useId();
  const [isOpen, setOpen] = useState(false);
  const [versions, setVersions] = useState<CanvasVersions | 'failed'>();
  const {trigger, popup} = useMenuBounds(isOpen, 300, 380, 'below-end');
  const tooltip = useTooltip(t('Version history'));
  useEffect(() => {
    if (!isOpen) return;
    let isCurrent = true;
    void load().then(found => isCurrent && setVersions(found ?? 'failed'), () => isCurrent && setVersions('failed'));
    return () => void (isCurrent = false);
  }, [isOpen]);
  const close = () => popup.current?.hidePopover?.();
  const list = versions && versions !== 'failed' ? [...versions.versions].sort((a, b) => b.version - a.version) : undefined;
  return (
    <>
      <button ref={trigger} type="button" className="kit-button kit-button--ghost kit-button--icon-sm code-canvas__icon" aria-label={t('Version history')} popoverTarget={id} aria-controls={id} aria-expanded={isOpen} aria-haspopup="dialog" {...tooltip.trigger}>
        <History size={16} strokeWidth={1.75} aria-hidden />
      </button>
      {tooltip.tip}
      <div ref={popup} id={id} popover="auto" className="kit-menu code-canvas-history" role="dialog" aria-label={t('Version history')} data-menu-open={isOpen || undefined}
        onToggle={event => {
          if (event.newState === 'open' && document.activeElement === trigger.current) popup.current?.querySelector<HTMLElement>('button')?.focus();
        }}
        onBeforeToggle={event => {
          if (event.target !== event.currentTarget) return;
          const opening = event.newState === 'open';
          if (!opening && event.currentTarget.contains(document.activeElement)) trigger.current?.focus();
          setOpen(opening);
        }}>
        {isOpen ? (
          <>
            <div className="code-canvas-history__head">
              <strong>{t('Versions')}</strong>
              <button type="button" className="kit-button kit-button--ghost kit-button--xs" disabled={viewing <= 1} onClick={() => (close(), onCompare(viewing))}>
                <GitCompare size={13} strokeWidth={1.75} aria-hidden />
                {t('Compare with previous')}
              </button>
            </div>
            {versions === 'failed' ? <CodeEmpty>{t('Couldn’t load the versions.')}</CodeEmpty>
              : !list ? <LoadingRows />
              : (
                <div className="code-canvas-history__list">
                  {list.map(each => (
                    <button key={each.version} type="button" className="code-canvas-history__row" aria-current={each.version === viewing || undefined} onClick={() => (close(), onPick(each.version))}>
                      <span className="code-canvas-history__line">
                        <span className="code-canvas-history__version">{t('v{1}', each.version)}</span>
                        <span>{each.author === 'agent' ? t('Agent') : t('You')}</span>
                        <span className="code-canvas-history__time">{dayjs(each.createdAt).fromNow()}</span>
                        {each.version === versions?.currentVersion ? <span className="code-canvas-history__time">{t('Latest')}</span> : null}
                      </span>
                      {each.summary ? <span className="code-canvas-history__summary">{each.summary}</span> : null}
                    </button>
                  ))}
                </div>
              )}
          </>
        ) : null}
      </div>
    </>
  );
}

/** Pierre's renderer where it can draw, else the plain coloured lines. */
class DiffBoundary extends Component<{fallback: ReactNode; children: ReactNode}, {failed: boolean}> {
  override state = {failed: false};
  static getDerivedStateFromError() { return {failed: true}; }
  override render() { return this.state.failed ? this.props.fallback : this.props.children; }
}

function CanvasDiffView({diff, name, onClose}: {diff: CanvasDiff | 'loading'; name: string; onClose(): void}) {
  const scheme = usePageScheme();
  const text = diff === 'loading' ? '' : diff.diff;
  const cacheKey = diff === 'loading' ? undefined : `canvas:${diff.artifactId}:${diff.fromVersion}:${diff.toVersion}`;
  const parsed = useMemo((): FileDiffMetadata | undefined => {
    if (!text.trim()) return undefined;
    try {
      const quoted = (prefix: string) => /[\s"\\]/.test(name) ? JSON.stringify(prefix + name) : prefix + name;
      const before = quoted('a/'), after = quoted('b/');
      const patch = /^diff --git /m.test(text)
        ? text
        : /^--- /m.test(text)
          ? `diff --git ${before} ${after}\n${text}`
          : `diff --git ${before} ${after}\n--- ${before}\n+++ ${after}\n${text}`;
      const file = parsePatchFiles(patch.endsWith('\n') ? patch : patch + '\n', cacheKey, true)[0]?.files[0];
      return file?.hunks.length ? {...file, lang: diffLanguage(getFiletypeFromFileName(name)) as SupportedLanguages} : undefined;
    } catch {
      return undefined;
    }
  }, [text, name, cacheKey]);
  const plain = <PatchLines patch={text} />;
  return (
    <div className="code-canvas__diff" aria-label={t('Changes')}>
      <div className="code-canvas__diff-head">
        {diff === 'loading' ? <span className="code-canvas__muted">{t('Loading…')}</span> : (
          <>
            <span className="code-canvas__diff-range">{t('v{1} to v{2}', diff.fromVersion, diff.toVersion)}</span>
            <LineCounts added={diff.linesAdded} removed={diff.linesDeleted} />
          </>
        )}
        <span className="code-canvas__space" />
        <IconButton label={t('Close changes')} onClick={onClose}><X size={16} strokeWidth={1.75} aria-hidden /></IconButton>
      </div>
      <div className="code-canvas__diff-body code-well">
        {diff === 'loading' ? <LoadingRows kind="source" /> : parsed ? (
          <DiffBoundary fallback={plain}>
            <Suspense fallback={plain}>
              <DiffRenderer name={name} previous={name} fileDiff={parsed} diffStyle="unified" themeType={scheme} />
            </Suspense>
          </DiffBoundary>
        ) : text.trim() ? plain : <CodeEmpty>{t('No changes between these versions.')}</CodeEmpty>}
      </div>
    </div>
  );
}

/** The source of the viewed version, or the person's edit of it, with a note and Save new version. */
function CodeEditor({text, isDirty, isSaving, note, onText, onNote, onSave, onDiscard}: {text: string; isDirty: boolean; isSaving: boolean; note: string; onText(text: string): void; onNote(note: string): void; onSave(): void; onDiscard(): void}) {
  const field = useRef<HTMLTextAreaElement>(null);
  // Escape gives Tab back to the page for one press, so the field never holds the keyboard.
  const tabLeaves = useRef(false);
  const keys = (event: KeyboardEvent<HTMLTextAreaElement | HTMLInputElement>) => {
    if ((event.metaKey || event.ctrlKey) && (event.key === 's' || event.key === 'Enter')) {
      event.preventDefault();
      return onSave();
    }
    if (event.currentTarget !== field.current) return;
    if (event.key === 'Escape') return void (tabLeaves.current = true);
    if (event.key !== 'Tab' || event.altKey || event.metaKey || event.ctrlKey || tabLeaves.current) return void (tabLeaves.current = false);
    event.preventDefault();
    const element = field.current;
    const {selectionStart: start, selectionEnd: end, value} = element;
    let next = value, caret = start;
    if (event.shiftKey) {
      const lineStart = value.lastIndexOf('\n', start - 1) + 1;
      if (value.startsWith('  ', lineStart)) [next, caret] = [value.slice(0, lineStart) + value.slice(lineStart + 2), Math.max(lineStart, start - 2)];
    } else [next, caret] = [value.slice(0, start) + '  ' + value.slice(end), start + 2];
    onText(next);
    requestAnimationFrame(() => element.setSelectionRange(caret, caret));
  };
  return (
    <div className="code-canvas__code">
      <textarea ref={field} className="code-canvas__source" aria-label={t('Source')} spellCheck={false} autoCapitalize="off" autoComplete="off" value={text} onChange={event => onText(event.target.value)} onKeyDown={keys} />
      <div className="code-canvas__editbar">
        {isDirty ? <span className="code-canvas__dirty" role="status">{t('Unsaved')}</span> : null}
        <input className="code-canvas__note" aria-label={t('Version note')} placeholder={t('Version note (optional)')} value={note} disabled={!isDirty} onChange={event => onNote(event.target.value)} onKeyDown={keys} />
        <button type="button" className="kit-button kit-button--ghost kit-button--sm" disabled={!isDirty || isSaving} onClick={onDiscard}>{t('Discard')}</button>
        <button type="button" className="kit-button kit-button--default kit-button--sm" disabled={!isDirty || isSaving} aria-keyshortcuts="Meta+S" onClick={onSave}>{t('Save new version')}</button>
      </div>
    </div>
  );
}

/** The Canvas tab: `artifactId` is the artifact to show (the one the agent just made), else the first. */
export default function CanvasPanel({env, chat, chatId, isVisible, artifactId}: {env: CanvasEnv; chat: Pick<Chat, 'addDraft'>; chatId: string; isVisible: boolean; artifactId?: string | undefined}) {
  const accountId = Number(env.accountId);
  const place = useRef<HTMLElement>(null);
  const preview = useRef<HTMLDivElement>(null);
  const [artifacts, setArtifacts] = useState<CanvasSummary[]>();
  const [isSupported, setSupported] = useState(true);
  const [chosen, setChosen] = useState(artifactId);
  const [version, setVersion] = useState<number>();
  const [view, setView] = useState<CanvasView | 'failed'>();
  const [reads, setReads] = useState(0);
  const [mode, setMode] = useState<Mode>('preview');
  const [isWide, setWide] = useState(false);
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [note, setNote] = useState('');
  const [arrived, setArrived] = useState<Record<string, number>>({});
  const [error, setError] = useState<string>();
  const [diff, setDiff] = useState<CanvasDiff | 'loading'>();
  const [isSaving, setSaving] = useState(false);
  const [copied, setCopied] = useState(false);
  const [frame, setFrame] = useState<{html: string; key: number}>();
  const fail = (failure: unknown, fallback: string) => env.toaster.show({kind: 'error', title: plainMessage(failure, fallback)});

  const readList = useCallback(async () => {
    try {
      setArtifacts(canvasList(await env.daemon.query('canvas.list', {accountId, sessionId: chatId})));
      setSupported(true);
    } catch {
      // An older daemon has no canvas: the empty state, with nothing to make one.
      setArtifacts(before => before ?? []);
      setSupported(false);
    }
  }, [env.daemon, accountId, chatId]);
  useEffect(() => void readList(), [readList]);
  // Shown again, the list catches up with what changed while it was hidden.
  const wasVisible = useRef(isVisible);
  useEffect(() => {
    if (isVisible && !wasVisible.current) void readList();
    wasVisible.current = isVisible;
  }, [isVisible, readList]);
  useEffect(() => {
    if (artifactId) setChosen(artifactId);
    setVersion(undefined);
  }, [artifactId]);

  const selected = chosen ?? artifacts?.[0]?.id;
  const shown = view && view !== 'failed' && view.id === selected ? view : undefined;
  // An edit belongs to the version it was made from: another version shows as written, and the edit waits for its return.
  const draftKey = selected ? `${selected}@${version ?? 'latest'}` : undefined;
  const draft = draftKey ? drafts[draftKey] : undefined;
  const isDirty = !!shown && draft !== undefined && draft !== shown.content;
  const source = draft ?? shown?.content ?? '';

  useEffect(() => {
    if (!selected) return void setView(undefined);
    let isCurrent = true;
    void env.daemon.query('canvas.get', {accountId, sessionId: chatId, artifactId: selected, ...(version ? {version} : {})})
      .then(found => isCurrent && setView(found && typeof found === 'object' ? found as CanvasView : 'failed'), () => isCurrent && setView('failed'));
    return () => void (isCurrent = false);
  }, [env.daemon, accountId, chatId, selected, version, reads]);

  const heard = useEffectEvent((data: Record<string, unknown>) => {
    const event = canvasUpdated(data, accountId, chatId);
    if (!event) return;
    void readList();
    if (event.action === 'created' && !artifactId) setChosen(event.artifactId);
    if (event.artifactId !== selected) return;
    // The person's unsaved edit stays: a notice offers the agent's version instead.
    if (isDirty) return setArrived(before => ({...before, [event.artifactId]: event.version}));
    setReads(count => count + 1);
  });
  useEffect(() => {
    const stop = env.subscribe?.([CANVAS_EVENT], ({data}) => heard(data));
    return () => {
      stop?.();
    };
  }, [env.subscribe]);

  useEffect(() => {
    const element = place.current;
    if (!element) return;
    const measure = () => setWide(element.clientWidth >= SPLIT_WIDTH);
    measure();
    const watcher = new ResizeObserver(measure);
    watcher.observe(element);
    return () => watcher.disconnect();
  }, [artifacts !== undefined, !!selected]);
  const layout: Mode = mode === 'split' && !isWide ? 'preview' : mode;

  // The preview follows the source: the saved version at once, an edit once it has settled.
  const kind = shown?.kind;
  useEffect(() => {
    if (!kind || !preview.current) return;
    const element = preview.current;
    const timer = setTimeout(() => {
      const {variables, scheme} = themeOf(element);
      setError(undefined);
      setFrame(before => ({html: buildCanvasDocument(kind, source, variables, scheme), key: (before?.key ?? 0) + 1}));
    }, isDirty ? PREVIEW_SETTLE_MS : 0);
    return () => clearTimeout(timer);
  }, [kind, source]);

  const setDraft = (text: string | undefined) => draftKey && setDrafts(before => {
    const next = {...before};
    if (text === undefined) delete next[draftKey]; else next[draftKey] = text;
    return next;
  });
  const afterSave = (saved: CanvasView) => {
    setDrafts(before => Object.fromEntries(Object.entries(before).filter(([key]) => !key.startsWith(`${saved.id}@`))));
    setArrived(before => ({...before, [saved.id]: 0}));
    setChosen(saved.id);
    setVersion(undefined);
    setView(saved);
    setDiff(undefined);
    setNote('');
    void readList();
  };
  const save = async () => {
    if (!shown || !isDirty || isSaving) return;
    setSaving(true);
    try {
      afterSave(await env.daemon.mutate('canvas.update', {accountId, sessionId: chatId, artifactId: shown.id, content: source, ...(note.trim() ? {summary: note.trim()} : {})}) as CanvasView);
    } catch (failure) {
      fail(failure, t('The canvas could not be saved.'));
    } finally {
      setSaving(false);
    }
  };
  const revert = async (to: number) => {
    if (!shown) return;
    try {
      afterSave(await env.daemon.mutate('canvas.revert', {accountId, sessionId: chatId, artifactId: shown.id, version: to}) as CanvasView);
    } catch (failure) {
      fail(failure, t('The canvas could not be reverted.'));
    }
  };
  const compare = async (from: number, to?: number) => {
    if (!shown) return;
    setDiff('loading');
    try {
      setDiff(await env.daemon.query('canvas.diff', {accountId, sessionId: chatId, artifactId: shown.id, fromVersion: from, ...(to ? {toVersion: to} : {})}) as CanvasDiff);
    } catch (failure) {
      setDiff(undefined);
      fail(failure, t('The changes could not be loaded.'));
    }
  };
  const create = async () => {
    try {
      afterSave(await env.daemon.mutate('canvas.update', {accountId, sessionId: chatId, title: t('Untitled'), kind: 'markdown', content: `# ${t('Untitled')}\n`}) as CanvasView);
      setMode(isWide ? 'split' : 'code');
    } catch (failure) {
      fail(failure, t('The canvas could not be made.'));
    }
  };
  const copy = async () => {
    try {
      await env.copy(source);
      setCopied(true);
      setTimeout(() => setCopied(false), 1_500);
    } catch (failure) {
      fail(failure, t('The source could not be copied.'));
    }
  };
  const askToFix = () => {
    if (!shown || !error) return;
    try {
      chat.addDraft(t('The canvas “{1}” (v{2}) shows this error in its preview. Please fix it:\n\n{3}', shown.title || t('Untitled'), shown.version, error));
      focusMainComposer();
    } catch (failure) {
      fail(failure, t('The error could not be added to the chat.'));
    }
  };
  const loadLatest = () => {
    setDraft(undefined);
    if (selected) setArrived(before => ({...before, [selected]: 0}));
    setVersion(undefined);
    setReads(count => count + 1);
  };

  if (artifacts === undefined) return <section ref={place} className="code-canvas" aria-label={t('Canvas')} aria-busy="true" />;
  if (!selected) {
    return (
      <section ref={place} className="code-canvas" aria-label={t('Canvas')}>
        <div className="code-canvas__empty">
          <CodeEmpty>{t('No canvas yet. When the agent makes a page, a document or a component, it opens here.')}</CodeEmpty>
          {isSupported ? (
            <button type="button" className="kit-button kit-button--outline kit-button--sm" onClick={() => void create()}>
              <Plus size={14} strokeWidth={1.75} aria-hidden />
              {t('New canvas')}
            </button>
          ) : null}
        </div>
      </section>
    );
  }
  const summary = artifacts.find(each => each.id === selected);
  const title = shown?.title || summary?.title || t('Untitled');
  const current = shown?.currentVersion ?? summary?.currentVersion ?? 0;
  const newer = arrived[selected] ?? 0;
  return (
    <section ref={place} className="code-canvas" aria-label={t('Canvas')}>
      <div className="code-canvas__bar">
        {artifacts.length > 1 ? (
          <div className="code-canvas__switcher">
            <Select isSmall label={t('Artifact')} value={selected} options={artifacts.map(each => ({value: each.id, label: each.title || t('Untitled')}))}
              onChange={id => (setChosen(id), setVersion(undefined), setDiff(undefined), setNote(''))} />
          </div>
        ) : (
          <span className="code-canvas__name">
            <span className="code-canvas__title" title={title}>{title}</span>
            {shown ? <span className="code-canvas__muted">{KIND_WORDS[shown.kind]}</span> : null}
          </span>
        )}
        {shown ? <span className="code-canvas__chip" title={t('Version {1} of {2}', shown.version, current)}>{t('v{1}', shown.version)}</span> : null}
        <span className="code-canvas__space" />
        <div className="code-canvas__modes" role="group" aria-label={t('View')}>
          {MODES.map(each => (
            <button key={each.mode} type="button" aria-pressed={!diff && layout === each.mode} disabled={each.mode === 'split' && !isWide} title={each.mode === 'split' && !isWide ? t('Widen the panel to split') : undefined}
              onClick={() => (setMode(each.mode), setDiff(undefined))}>{each.label}</button>
          ))}
        </div>
        {shown ? <VersionHistory viewing={shown.version} load={async () => await env.daemon.query('canvas.versions', {accountId, sessionId: chatId, artifactId: shown.id}) as CanvasVersions}
          onPick={picked => (setVersion(picked === current ? undefined : picked), setDiff(undefined))} onCompare={viewed => void compare(viewed - 1, viewed)} /> : null}
        <IconButton label={copied ? t('Copied') : t('Copy source')} isDisabled={!shown} onClick={() => void copy()}>
          {copied ? <Check size={16} strokeWidth={1.75} aria-hidden /> : <Copy size={16} strokeWidth={1.75} aria-hidden />}
        </IconButton>
      </div>
      {shown && shown.version < current ? (
        <div className="code-canvas__notice" role="status">
          <span className="code-canvas__notice-text">{t('Viewing v{1} of v{2}', shown.version, current)}</span>
          <button type="button" className="kit-button kit-button--ghost kit-button--xs" onClick={() => void compare(shown.version, current)}>{t('View diff')}</button>
          <button type="button" className="kit-button kit-button--ghost kit-button--xs" onClick={() => void revert(shown.version)}>{t('Revert to v{1}', shown.version)}</button>
          <button type="button" className="kit-button kit-button--ghost kit-button--xs" onClick={() => (setVersion(undefined), setDiff(undefined))}>{t('Latest')}</button>
        </div>
      ) : null}
      {isDirty && newer > (shown?.version ?? 0) ? (
        <div className="code-canvas__notice" role="status">
          <span className="code-canvas__notice-text">{t('Updated to v{1}', newer)}</span>
          <button type="button" className="kit-button kit-button--ghost kit-button--xs" onClick={loadLatest}>{t('Load latest')}</button>
        </div>
      ) : null}
      {error && layout !== 'code' && !diff ? (
        <div className="code-canvas__notice" data-tone="error" role="alert">
          <CircleAlert size={14} strokeWidth={1.75} aria-hidden />
          <span className="code-canvas__notice-text code-canvas__error" title={error}>{error}</span>
          <button type="button" className="kit-button kit-button--ghost kit-button--xs" onClick={() => setMode(isWide ? 'split' : 'code')}>{t('Show code')}</button>
          <button type="button" className="kit-button kit-button--ghost kit-button--xs" onClick={askToFix}>{t('Ask agent to fix')}</button>
        </div>
      ) : null}
      {view === 'failed' && !shown ? <CodeEmpty>{t('This canvas could not be opened.')}</CodeEmpty> : null}
      {diff ? <CanvasDiffView diff={diff} name={`${title}.${EXTENSIONS[shown?.kind ?? 'html']}`} onClose={() => setDiff(undefined)} /> : null}
      <div className="code-canvas__body" data-layout={layout} hidden={!!diff || !shown}>
        <div ref={preview} className="code-canvas__preview" hidden={layout === 'code'}>
          {frame ? <CanvasFrame key={frame.key} html={frame.html} title={title} onError={setError} onLink={url => env.open(url)} /> : null}
        </div>
        {layout !== 'preview' && shown ? (
          <CodeEditor text={source} isDirty={isDirty} isSaving={isSaving} note={note} onText={setDraft} onNote={setNote} onSave={() => void save()} onDiscard={() => (setDraft(undefined), setNote(''))} />
        ) : null}
      </div>
    </section>
  );
}
