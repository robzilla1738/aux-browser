// Browse the repository in the split or use ⌘P to go straight to a file, :line, or @symbol. A file opens in the Files
// editor (CodeEditor.tsx), which loads on its own the first time one does.
import {LoadingRows} from '../LoadingRows.tsx';
import {ChevronLeft, Code2, Search, X} from 'lucide-react';
import {lazy, Suspense, useEffect, useId, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent, type ReactNode} from 'react';
import {Dialog} from '../../settings/kit/Kit.tsx';
import {t} from '../../strings/t.ts';
import {codeError, dispatchCodeCard, fuzzyFiles, OPEN_IN_KEY, type OpenTarget, type RepoFile} from './code.ts';
import {fetchCode, useCode} from './data.ts';
import {useCodeCard, useStored} from './hooks.ts';
import type {OpenFile} from './ChangedFile.tsx';
import {attachToChat, CodeEmpty, CodeIconButton, useCodeHost, type CodeHost} from './parts.tsx';
import {rememberFileTargetLine} from './code-editor-model.ts';
import {codeLanguage} from '../view/code-highlighter.ts';
import './code-editor.css';

export {rememberFileTargetLine};

const SEARCH_LIMIT = 50;
export type QuickOpenParsed = {
  mode: 'file' | 'symbol';
  fileQuery: string;
  symbolQuery: string;
  line?: number;
  column?: number;
};

/** Parses ⌘P input supporting `path:line[:col]`, `@symbol`, and `path@symbol`. */
export function parseQuickOpenQuery(raw: string): QuickOpenParsed {
  const trimmed = raw.trim();
  if (trimmed.startsWith('@')) {
    return {mode: 'symbol', fileQuery: '', symbolQuery: trimmed.slice(1).trim()};
  }
  const atIndex = trimmed.indexOf('@');
  if (atIndex > 0) {
    return {
      mode: 'symbol',
      fileQuery: trimmed.slice(0, atIndex).trim(),
      symbolQuery: trimmed.slice(atIndex + 1).trim(),
    };
  }
  const lineMatch = /^(.*?):(\d+)(?::(\d+))?$/.exec(trimmed);
  if (lineMatch) {
    const line = Number(lineMatch[2]);
    const column = lineMatch[3] ? Number(lineMatch[3]) : undefined;
    return {
      mode: 'file',
      fileQuery: lineMatch[1]!.trim(),
      symbolQuery: '',
      ...(Number.isSafeInteger(line) && line > 0 ? {line} : {}),
      ...(column !== undefined && Number.isSafeInteger(column) && column > 0 ? {column} : {}),
    };
  }
  return {mode: 'file', fileQuery: trimmed, symbolQuery: ''};
}

export type DaemonSearchFileHit = {path: string; score?: number};
export type DaemonSearchSymbolHit = {name: string; kind?: string; path: string; line: number; character?: number; containerName?: string};
/** The language servers an `@symbol` search asked (the daemon's `LspManager.workspaceServers`): those answering, and those
 * installed that couldn't start, with why. */
export type DaemonSymbolServers = {running: string[]; unavailable: {server: string; reason: string}[]};
export type DaemonSearchReply = {
  files?: DaemonSearchFileHit[];
  symbols?: DaemonSearchSymbolHit[];
  languageServers?: DaemonSymbolServers;
  line?: number;
  column?: number;
  total?: number;
  truncated?: boolean;
};

/** What an empty list says: for `@symbol`, that no language server answered for the repository (or why it couldn't
 * start) when none did, else that no symbol matches. */
export function emptyPickerText(mode: QuickOpenParsed['mode'], servers: DaemonSymbolServers | undefined): string {
  if (mode !== 'symbol') return t('No files match.');
  if (!servers || servers.running.length) return t('No symbols match.');
  const failed = servers.unavailable[0];
  return failed
    ? t('No symbols: the {1} language server couldn’t start. {2}', failed.server, failed.reason)
    : t('No symbols: no language server is running for this repository.');
}

type PickerItem =
  | {kind: 'file'; key: string; path: string; line?: number}
  | {kind: 'symbol'; key: string; name: string; symbolKind?: string; containerName?: string; path: string; line: number};

export type FileMatch = {line: number; start: number; end: number};

export function findFileMatches(lines: readonly string[], query: string, limit = 2_000): FileMatch[] {
  const needle = query.toLowerCase();
  if (!needle) return [];
  const matches: FileMatch[] = [];
  for (let i = 0; i < lines.length && matches.length < limit; i++) {
    const lower = lines[i]!.toLowerCase();
    let at = lower.indexOf(needle);
    while (at >= 0 && matches.length < limit) {
      matches.push({line: i + 1, start: at, end: at + needle.length});
      at = lower.indexOf(needle, at + Math.max(1, needle.length));
    }
  }
  return matches;
}

export function languageForPath(path: string): string {
  const name = (path.split('/').pop() ?? path).toLowerCase();
  const ext = name.includes('.') ? name.split('.').pop()! : name;
  return codeLanguage(ext) !== 'text' ? codeLanguage(ext) : codeLanguage(name);
}

function isUnsupportedSearchError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const status = (error as {status?: unknown}).status;
  if (status === 404 || status === 405 || status === 501) return true;
  const message = error instanceof Error ? error.message : String((error as {message?: unknown}).message ?? '');
  return /\b(not found|unknown|no such|unsupported|not implemented|no procedure)\b/i.test(message);
}

/** Adds a file of the chat's repository to its composer's message, as a text file. */
export async function attachRepoFile(host: Pick<CodeHost, 'api' | 'sessionId' | 'toast' | 'chat'>, path: string): Promise<void> {
  const file = await fetchCode<RepoFile>(host.api, host.sessionId, 'file', {path}).catch(error => (host.toast('error', codeError(error)), null));
  if (!file) return;
  if (typeof file.text !== 'string') return void host.toast('error', t('Only text files can be added.'));
  await attachToChat(host.chat, [new File([file.text], path.split('/').pop() || path, {type: 'text/plain'})]);
}

export type CodeFileViewProps = {
  path: string;
  initialLine?: number;
  openIn: OpenFile | undefined;
  onSelectFile?(path: string, line?: number): void;
  onClose(): void;
};

type Editor = typeof import('./CodeEditor.tsx');
let editorLoading: Promise<Editor> | undefined;
/** Loads the Files editor ahead of the first file (it waits until then otherwise). */
export const preloadCodeEditor = (): Promise<Editor> => (editorLoading ??= import('./CodeEditor.tsx'));
const LazyEditor = lazy(preloadCodeEditor);

/** One of the repository's files, in the Files editor. */
export function CodeFileView(props: CodeFileViewProps) {
  return (
    <Suspense fallback={<CodeFileSkeleton path={props.path} onClose={props.onClose} isLoading />}>
      <LazyEditor {...props} />
    </Suspense>
  );
}

/** A file's bar and well before its text is there (`isLoading`: rows that show it's coming), or with a state in place of
 * the text: too large, binary, gone. */
export function CodeFileSkeleton({path, onClose, isLoading, children}: {path: string; onClose(): void; isLoading: boolean; children?: ReactNode}) {
  return (
    <div className="code-file-view">
      <div className="code-file__bar">
        <CodeIconButton label={t('Back')} onClick={onClose}>
          <ChevronLeft size={14} strokeWidth={2} aria-hidden />
        </CodeIconButton>
        <span className="code-file__path" title={path}>{path}</span>
      </div>
      {isLoading ? (
        <div className="code-well code-file code-file-skeleton" role="status" aria-label={t('Loading…')}>
          {[62, 48, 74, 30, 56, 40, 68, 22].map((width, index) => (
            <span key={index} className="code-file-skeleton__row" style={{'--aux-skeleton-width': `${width}%`} as CSSProperties} />
          ))}
        </div>
      ) : children}
    </div>
  );
}

/** ⌘P in a coding chat: files, `:line` jumps, and `@symbol` lookups. Return opens, ⌘Return attaches to message. */
export function QuickOpenDialog({onOpenFile}: {onOpenFile(path: string, line?: number): void}) {
  const host = useCodeHost();
  const {sessionId} = host;
  const {finder: isOpen} = useCodeCard(sessionId);
  const close = () => void dispatchCodeCard(sessionId, {type: 'finder', open: false});
  const handleChoose = (path: string, line?: number) => {
    rememberFileTargetLine(sessionId, path, line);
    onOpenFile(path, line);
  };
  return (
    <Dialog title={t('Go to file')} description={t('Return opens it beside the chat. ⌘Return adds it to your message.')} isOpen={isOpen} onClose={close} footer={null}>
      {isOpen ? <FilePicker onChoose={handleChoose} onDismiss={close} /> : null}
    </Dialog>
  );
}

export function RepositoryFiles({path, onOpenFile}: {path: string | undefined; onOpenFile(path: string | undefined, line?: number): void}) {
  const host = useCodeHost();
  const editorId = useStored(OPEN_IN_KEY, null);
  const targets = useCode<{targets: OpenTarget[]}>(host.api, host.sessionId, 'openTargets', {}, {enabled: !!path, staleTime: 60_000}).data?.targets ?? [];
  const editor = targets.find(target => target.id === editorId && target.kind === 'editor') ?? targets.find(target => target.kind === 'editor');
  const openIn: OpenFile | undefined = editor
    ? Object.assign(
        (file: string, line?: number) =>
          void host.api.mutate('openIn', {target: editor.id, path: file, ...(line ? {line} : {})}).catch(error => host.toast('error', codeError(error))),
        {label: editor.label},
      )
    : undefined;
  const choose = (nextPath: string, line?: number) => {
    rememberFileTargetLine(host.sessionId, nextPath, line);
    onOpenFile(nextPath, line);
  };
  return (
    <div className="code-files">
      {path ? <CodeFileView path={path} openIn={openIn} onSelectFile={choose} onClose={() => onOpenFile(undefined)} /> : <FilePicker onChoose={choose} />}
    </div>
  );
}

function FilePicker({onChoose, onDismiss}: {onChoose(path: string, line?: number): void; onDismiss?(): void}) {
  const host = useCodeHost();
  const {sessionId} = host;
  const listId = useId();
  const [query, setQuery] = useState('');
  const [chosen, setSelected] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const parsed = useMemo(() => parseQuickOpenQuery(query), [query]);

  // Prefer daemon-side watched fuzzy + LSP @symbol index (`code.searchFiles`), falling back seamlessly to `code.files`.
  const [daemonSearch, setDaemonSearch] = useState<{query: string; reply: DaemonSearchReply} | undefined>();
  const [searchUnsupported, setSearchUnsupported] = useState(false);

  useEffect(() => {
    const trimmed = query.trim();
    if (!trimmed || searchUnsupported) {
      setDaemonSearch(undefined);
      return;
    }
    let active = true;
    const timer = setTimeout(() => {
      void host.api
        .query<DaemonSearchReply | undefined>('searchFiles', {query: trimmed, limit: SEARCH_LIMIT})
        .then(
          reply => {
            if (!active) return;
            if (reply && (Array.isArray(reply.files) || Array.isArray(reply.symbols))) {
              setDaemonSearch({query: trimmed, reply});
            } else {
              setSearchUnsupported(true);
            }
          },
          error => {
            if (!active) return;
            if (isUnsupportedSearchError(error)) setSearchUnsupported(true);
            else setDaemonSearch(undefined);
          },
        );
    }, 35);
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [host.api, query, searchUnsupported]);

  const files = useCode<{files: string[]}>(host.api, sessionId, 'files', {}, {staleTime: 5_000});

  const items = useMemo<PickerItem[]>(() => {
    const trimmed = query.trim();
    if (daemonSearch && daemonSearch.query === trimmed) {
      const {reply} = daemonSearch;
      const line = reply.line ?? parsed.line;
      const out: PickerItem[] = [];
      if (parsed.mode === 'symbol' && reply.symbols?.length) {
        for (const sym of reply.symbols) {
          out.push({
            kind: 'symbol',
            key: `sym:${sym.path}:${sym.line}:${sym.character ?? 0}:${sym.name}:${out.length}`,
            name: sym.name,
            ...(sym.kind ? {symbolKind: sym.kind} : {}),
            ...(sym.containerName ? {containerName: sym.containerName} : {}),
            path: sym.path,
            line: sym.line,
          });
        }
      }
      for (const hit of reply.files ?? []) {
        out.push({kind: 'file', key: `file:${hit.path}`, path: hit.path, ...(line ? {line} : {})});
      }
      if (parsed.mode !== 'symbol' && reply.symbols?.length) {
        for (const sym of reply.symbols) {
          out.push({
            kind: 'symbol',
            key: `sym:${sym.path}:${sym.line}:${sym.character ?? 0}:${sym.name}:${out.length}`,
            name: sym.name,
            ...(sym.kind ? {symbolKind: sym.kind} : {}),
            ...(sym.containerName ? {containerName: sym.containerName} : {}),
            path: sym.path,
            line: sym.line,
          });
        }
      }
      if (out.length || parsed.mode === 'symbol') return out;
    }
    const localQuery = parsed.mode === 'symbol' ? parsed.fileQuery || parsed.symbolQuery : parsed.fileQuery;
    return fuzzyFiles(files.data?.files ?? [], localQuery, SEARCH_LIMIT).map(path => ({
      kind: 'file',
      key: `file:${path}`,
      path,
      ...(parsed.line ? {line: parsed.line} : {}),
    }));
  }, [daemonSearch, query, parsed, files.data]);

  // The list is read again while the dialog is open: a selection past its new end moves to its last row.
  const selected = Math.min(chosen, Math.max(items.length - 1, 0));
  const choose = (item: PickerItem, attaches: boolean) => {
    onDismiss?.();
    if (attaches) void attachRepoFile(host, item.path);
    else onChoose(item.path, item.line);
  };
  const keys = (event: KeyboardEvent<HTMLInputElement>) => {
    const step = ({ArrowDown: 1, ArrowUp: -1} as Record<string, number>)[event.key];
    if (step) {
      event.preventDefault();
      setSelected(items.length ? (selected + step + items.length) % items.length : 0);
    } else if (event.key === 'Enter' && !event.nativeEvent.isComposing && items[selected]) {
      event.preventDefault();
      choose(items[selected]!, event.metaKey || event.ctrlKey);
    }
  };
  useEffect(() => void list.current?.querySelector(`[data-index="${selected}"]`)?.scrollIntoView({block: 'nearest'}), [selected]);

  const isLoading = !daemonSearch && !files.data && !files.error;

  return (
    <>
      <div className="code-quick-open__search">
        <Search size={14} strokeWidth={1.75} className="code-quick-open__search-icon" aria-hidden />
        <input
          ref={inputRef}
          className="kit-input code-quick-open__input"
          autoFocus
          role="combobox"
          aria-expanded
          aria-controls={listId}
          aria-activedescendant={items[selected] ? `${listId}-${selected}` : undefined}
          aria-label={t('File name')}
          placeholder={`${t('Search files by name')} (:line, @symbol)`}
          value={query}
          onChange={event => {
            setQuery(event.target.value);
            setSelected(0);
          }}
          onKeyDown={keys}
        />
        {query ? (
          <button
            type="button"
            className="code-quick-open__clear"
            aria-label={t('Clear search')}
            onClick={() => {
              setQuery('');
              setSelected(0);
              inputRef.current?.focus();
            }}
          >
            <X size={13} strokeWidth={2} aria-hidden />
          </button>
        ) : null}
      </div>
      <div ref={list} id={listId} role="listbox" aria-label={t('Files')} className="code-quick-open">
        {files.error && !items.length ? (
          <CodeEmpty>{codeError(files.error)}</CodeEmpty>
        ) : isLoading ? (
          <LoadingRows />
        ) : !items.length ? (
          <CodeEmpty>{emptyPickerText(parsed.mode, daemonSearch?.query === query.trim() ? daemonSearch.reply.languageServers : undefined)}</CodeEmpty>
        ) : (
          items.map((item, index) => {
            if (item.kind === 'symbol') {
              return (
                <div
                  key={item.key}
                  id={`${listId}-${index}`}
                  role="option"
                  aria-selected={index === selected}
                  data-index={index}
                  className="code-row code-quick-open__option"
                  title={`${item.path}:${item.line}`}
                  onMouseMove={() => (index !== selected ? setSelected(index) : undefined)}
                  onClick={event => choose(item, event.metaKey || event.ctrlKey)}
                >
                  <Code2 size={13} strokeWidth={1.75} className="code-muted" aria-hidden />
                  <span className="code-quick-open__name aux-ltr">{item.name}</span>
                  {item.symbolKind ? <span className="code-muted code-quick-open__kind">{item.symbolKind}</span> : null}
                  <span className="code-muted code-quick-open__folder aux-ltr">
                    {item.path}:{item.line}
                  </span>
                </div>
              );
            }
            const cut = item.path.lastIndexOf('/');
            return (
              <div
                key={item.key}
                id={`${listId}-${index}`}
                role="option"
                aria-selected={index === selected}
                data-index={index}
                className="code-row code-quick-open__option"
                title={item.line ? `${item.path}:${item.line}` : item.path}
                onMouseMove={() => (index !== selected ? setSelected(index) : undefined)}
                onClick={event => choose(item, event.metaKey || event.ctrlKey)}
              >
                <span className="code-quick-open__name">{item.path.slice(cut + 1)}</span>
                {cut > 0 ? <span className="code-muted code-quick-open__folder">{item.path.slice(0, cut)}</span> : null}
                {item.line ? <span className="code-muted code-tabular">{`:${item.line}`}</span> : null}
              </div>
            );
          })
        )}
      </div>
    </>
  );
}
