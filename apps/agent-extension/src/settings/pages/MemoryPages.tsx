import dayjs from 'dayjs';
import relativeTime from 'dayjs/plugin/relativeTime.js';
import {ChevronDown, ChevronRight, Clock, FileText, Folder, FolderOpen, SquareArrowOutUpRight} from 'lucide-react';
import {lazy, Suspense, useEffect, useRef, useState, type CSSProperties, type ReactNode} from 'react';
import type {Env} from '../env.ts';
import {Badge, Confirm, Failed, RowMenu, Skeleton, Spinner} from '../kit/Kit.tsx';
import {messageOf, plainMessage} from '../toasts.ts';
import {calendarTree, dailyEntries, byDay, canRevert, CHANGED_SINCE_OPENED, conversation, countsOf, details, diffLines, entryNote, entryTitle, filesChanged, firstFile, HISTORY_PAGE, historyDay, isLarge, memoryLabel, mergedSave, sizeLabel, totalsOf, tree, viewOf, type HistoryEntry, type MemoryFile, type TreeNode} from './memory-files.ts';
import {t} from '../../strings/t.ts';
import {isElementRtl} from '../../strings/dir.ts';
import {auxAddress} from '../../platform/pages.ts';

dayjs.extend(relativeTime);
// The Markdown renderer is the chat's; preload it in parallel with reading the selected file.
const loadSkillMarkdown = () => import('./SkillMarkdown.tsx');
const Markdown = lazy(loadSkillMarkdown);

const WIDTH_KEY = 'aux.settings.memory-list-width.v1';
const [MIN_WIDTH, START_WIDTH, MAX_WIDTH] = [176, 220, 480];
const exactTime = (at: string | number) => dayjs(at).format('YYYY-MM-DD HH:mm:ss Z');

/** The list at the left, the page at the right, and the divider between: dragged, or moved with the arrow keys. */
function Panes({env, list, children}: {env: Env; list: ReactNode; children: ReactNode}) {
  const clamp = (next: number) => Math.round(Math.min(MAX_WIDTH, Math.max(MIN_WIDTH, next)));
  const [width, setWidth] = useState(() => clamp(Number(env.localStorage.getItem(WIDTH_KEY)) || START_WIDTH));
  const frame = useRef<HTMLDivElement>(null);
  const resize = (next: number) => {
    const clamped = clamp(next);
    setWidth(clamped);
    env.localStorage.setItem(WIDTH_KEY, String(clamped));
  };
  return (
    <div ref={frame} className="settings-panes">
      <div className="settings-panes__list" style={{'--aux-memory-list-width': `${width}px`} as CSSProperties}>
        {list}
      </div>
      <div
        className="settings-panes__divider"
        role="separator"
        aria-orientation="vertical"
        aria-label={t('Resize the list')}
        aria-valuenow={width}
        aria-valuemin={MIN_WIDTH}
        aria-valuemax={MAX_WIDTH}
        tabIndex={0}
        onPointerDown={event => event.currentTarget.setPointerCapture(event.pointerId)}
        onPointerMove={event => {
          if (!event.currentTarget.hasPointerCapture(event.pointerId) || !frame.current) return;
          const box = frame.current.getBoundingClientRect();
          resize(isElementRtl(frame.current) ? box.right - event.clientX : event.clientX - box.left);
        }}
        onKeyDown={event => {
          if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
          event.preventDefault();
          const delta = (event.key === 'ArrowLeft' ? -16 : 16) * (isElementRtl(event.currentTarget) ? -1 : 1);
          resize(width + delta);
        }}
      />
      <div className="settings-panes__page">{children}</div>
    </div>
  );
}

const PageLoading = () => (
  <>
    <header className="settings-panes__bar">
      <Skeleton width={160} height={16} />
    </header>
    <div className="settings-panes__loading">
      {['33%', '100%', '83%', '67%'].map(width => (
        <Skeleton key={width} width={width} height={14} />
      ))}
    </div>
  </>
);
const Note = ({isError = false, children}: {isError?: boolean; children: ReactNode}) => (
  <p className="settings-panes__note" data-error={isError} role={isError ? 'alert' : undefined}>
    {children}
  </p>
);
const accountOf = async (env: Env) => (await env.daemon.binding()).accountId;

// ---- Overview

/** A folder starts open when it holds the selected page. */
function Tree({nodes, open, hrefOf, onOpen, depth = 0}: {nodes: TreeNode[]; open: string | undefined; hrefOf(path: string): string; onOpen(path: string): void; depth?: number}) {
  const [disclosures, setDisclosures] = useState<Record<string, boolean>>({});
  return (
    <ul className="settings-tree" style={{'--aux-tree-depth': depth} as CSSProperties}>
      {nodes.map(node => {
        const holdsOpen = open !== undefined && (node.month ? node.children.some(child => child.path === open) : open.startsWith(`${node.path}/`));
        const expanded = Object.hasOwn(disclosures, node.path) ? disclosures[node.path] : holdsOpen;
        return node.file ? (
          <li key={node.path}>
            <a href={hrefOf(node.path)} title={node.path} aria-current={node.path === open ? 'page' : undefined} onClick={event => (event.preventDefault(), onOpen(node.path))}>
              <FileText size={15} strokeWidth={1.75} aria-hidden />
              <span>{memoryLabel(node.path)}</span>
            </a>
          </li>
        ) : (
          <li key={node.path}>
            <button type="button" aria-expanded={expanded} onClick={() => setDisclosures({...disclosures, [node.path]: !expanded})}>
              {node.month ? null : expanded ? <FolderOpen size={16} strokeWidth={1.75} aria-hidden /> : <Folder size={16} strokeWidth={1.75} aria-hidden />}
              <span>{node.month ? node.name : memoryLabel(node.path)}</span>
              {node.month ? <small>{node.children.length}</small> : null}
              <ChevronRight className="settings-tree__chevron" size={14} strokeWidth={1.75} aria-hidden />
            </button>
            {expanded ? <Tree nodes={node.children} open={open} hrefOf={hrefOf} onOpen={onOpen} depth={node.month ? depth : depth + 1} /> : null}
          </li>
        );
      })}
    </ul>
  );
}

function MemoryDocument({accountId, path, content}: {accountId: string; path: string; content: string}) {
  const entries = dailyEntries(path, content);
  const [query, setQuery] = useState('');
  const [expanded, setExpanded] = useState<Set<number>>(() => new Set([0]));
  if (!entries) return <Markdown text={content} />;
  const search = query.trim().toLocaleLowerCase();
  const matches = entries.map((entry, index) => ({...entry, index})).filter(entry =>
    [entry.time, entry.title, entry.body].some(part => part.toLocaleLowerCase().includes(search)));
  const allOpen = matches.every(({index}) => expanded.has(index));
  return (
    <>
      <div className="settings-memory-tools">
        <input type="search" className="kit-input" aria-label={t('Find in this day')} placeholder={t('Find in this day')} value={query} onChange={event => setQuery(event.target.value)} />
        <button type="button" className="kit-button kit-button--ghost kit-button--sm" disabled={!matches.length} onClick={() => {
          const next = new Set(expanded);
          for (const {index} of matches) allOpen ? next.delete(index) : next.add(index);
          setExpanded(next);
        }}>{allOpen ? t('Collapse all') : t('Expand all')}</button>
      </div>
      {matches.length ? (
        <p className="settings-memory-times"><Clock size={13} aria-hidden />{t('Time saved · Local time on the source Mac')}</p>
      ) : <Note>{t('No matching notes')}</Note>}
      {matches.map(({time, title, body, session, index}) => (
        <section className="settings-memory-entry" key={index}>
          <button type="button" aria-expanded={expanded.has(index)} onClick={() => {
            const next = new Set(expanded);
            if (next.has(index)) next.delete(index);
            else next.add(index);
            setExpanded(next);
          }}>
            <time dateTime={time}>{time}</time><span>{title}</span><ChevronRight className="settings-tree__chevron" size={15} aria-hidden />
          </button>
          {expanded.has(index) ? (
            <div className="settings-memory-entry__body">
              <Markdown text={body} />
              {session ? <a className="kit-button kit-button--sm kit-button--ghost" title={session} href={auxAddress(`/u/${accountId}/tasks/${encodeURIComponent(session)}`)}>
                <SquareArrowOutUpRight size={13} aria-hidden />{t('Open source chat')}
              </a> : null}
            </div>
          ) : null}
        </section>
      ))}
    </>
  );
}

function FilePage({env, file, onSaved}: {env: Env; file: MemoryFile; onSaved(): void}) {
  const {daemon, toaster} = env;
  const [isOpened, setOpened] = useState(!isLarge(file));
  const [content, setContent] = useState<string>();
  const [isFailed, setFailed] = useState(false);
  const [asked, setAsked] = useState(0);
  const [updatedAt, setUpdatedAt] = useState(file.lastUpdatedAt);
  const [edit, setEdit] = useState<string>();
  const [isSaving, setSaving] = useState(false);
  const read = async () => (await daemon.query('memory.readFile', {accountId: await accountOf(env), filePath: file.path})) as {content: string; lastUpdatedAt: string | number | null};
  useEffect(() => {
    if (!isOpened) return;
    let isCurrent = true;
    void loadSkillMarkdown();
    void read().then(
      reply => (isCurrent ? (setContent(reply.content), setUpdatedAt(reply.lastUpdatedAt)) : undefined),
      () => (isCurrent ? setFailed(true) : undefined),
    );
    return () => void (isCurrent = false);
  }, [isOpened, asked]);
  const reveal = () => void accountOf(env).then(accountId => daemon.mutate('meta.open', {accountId, path: file.absolutePath, mode: 'reveal'})).catch(error => toaster.show({kind: 'error', title: plainMessage(error, t('Could not reveal this file.'))}));

  if (!isOpened)
    return (
      <div className="settings-empty settings-empty--plain">
        <p className="settings-empty__title" title={file.path}>{memoryLabel(file.path)}</p>
        <p className="settings-empty__description">{t('This file is {1}. Opening it may be slow.', sizeLabel(file.sizeBytes))}</p>
        <span className="settings-split">
          <button type="button" className="kit-button kit-button--outline" onClick={() => setOpened(true)}>
            {t('Open file')}
          </button>
          <RowMenu label={t('More file actions')} actions={[{label: env.isMac ? t('Reveal in Finder') : t('Show in folder'), onPress: reveal}]} />
        </span>
      </div>
    );
  if (isFailed) return <Failed title={t('Couldn’t load this page')} onRetry={() => (setFailed(false), setAsked(count => count + 1))} />;
  if (content === undefined) return <PageLoading />;

  const save = async () => {
    setSaving(true);
    try {
      // The file is read again just before writing: one the agent or another Mac changed is not overwritten.
      if ((await read()).content !== content) throw new Error(CHANGED_SINCE_OPENED);
      const written = (await daemon.mutate('memory.writeFile', {accountId: await accountOf(env), filePath: file.path, content: mergedSave(content, edit!)})) as {content: string; lastUpdatedAt: string | number | null};
      setContent(written.content);
      setUpdatedAt(written.lastUpdatedAt);
      setEdit(undefined);
      onSaved();
    } catch (error) {
      toaster.show({kind: 'error', title: messageOf(error) === CHANGED_SINCE_OPENED ? CHANGED_SINCE_OPENED : t('There was an error saving the memory file.')});
    }
    setSaving(false);
  };
  return (
    <>
      <header className="settings-panes__bar">
        <h2 className="settings-panes__title" title={file.path}>{memoryLabel(file.path)}</h2>
        <span className="settings-panes__controls">
          {updatedAt != null ? (
            <time className="settings-panes__when" dateTime={dayjs(updatedAt).toISOString()} title={exactTime(updatedAt)}>
              <Clock size={14} strokeWidth={1.75} aria-hidden />
              {dayjs(updatedAt).fromNow()}
            </time>
          ) : null}
          {edit === undefined ? (
            <button type="button" className="kit-button kit-button--default" onClick={() => setEdit(viewOf(content))}>
              {t('Edit')}
            </button>
          ) : (
            <span className="settings-panes__pair">
              <button type="button" className="kit-button kit-button--secondary kit-button--sm" disabled={isSaving} onClick={() => setEdit(undefined)}>
                {t('Cancel')}
              </button>
              <button type="button" className="kit-button kit-button--default kit-button--sm" disabled={isSaving} onClick={() => void save()}>
                {isSaving ? <Spinner /> : null}
                {t('Save')}
              </button>
            </span>
          )}
        </span>
      </header>
      {edit === undefined ? (
        <div className="settings-skill-page__body settings-memory-page">
          <article>
            <Suspense fallback={<pre className="settings-skill-page__plain">{viewOf(content)}</pre>}>
              <MemoryDocument accountId={env.accountId} path={file.path} content={content} />
            </Suspense>
          </article>
        </div>
      ) : (
        <textarea className="settings-panes__editor" aria-label={t('Edit {1}', file.path)} spellCheck={false} value={edit} readOnly={isSaving} onChange={event => setEdit(event.target.value)} />
      )}
    </>
  );
}

export function MemoryFiles({env}: {env: Env}) {
  const {daemon, toaster} = env;
  const [files, setFiles] = useState<MemoryFile[] | 'failed'>();
  const [directory, setDirectory] = useState<string>();
  const [isOpening, setOpening] = useState(false);
  const [asked, setAsked] = useState(0);
  const chosen = env.query.get('path') ?? undefined;
  useEffect(() => void loadSkillMarkdown(), []);
  useEffect(() => void accountOf(env).then(accountId => daemon.query('memory.listFiles', {accountId})).then(list => setFiles(list as MemoryFile[]), () => setFiles('failed')), [asked]);
  const retry = () => (setFiles(undefined), setAsked(count => count + 1));
  const listed = Array.isArray(files) ? files : undefined;
  useEffect(() => void accountOf(env).then(accountId => daemon.query('memory.getDirectory', {accountId})).then(path => setDirectory(path as string), () => {}), []);
  const nodes = tree(listed ?? []);
  const fallbackPath = listed?.length && !chosen ? firstFile(nodes)?.path : undefined;
  const activePath = chosen ?? fallbackPath;
  // With no file named in the address the first in the tree's order (the newest episodic page) is chosen, in place.
  useEffect(() => void (fallbackPath ? env.navigate('memories/files', {path: fallbackPath}, 'replace') : undefined), [fallbackPath]);
  const openFolder = async () => {
    setOpening(true);
    await daemon.mutate('meta.open', {accountId: await accountOf(env), path: directory, mode: 'open'}).catch(error => toaster.show({kind: 'error', title: plainMessage(error, t('There was an error opening the memory folder.'))}));
    setOpening(false);
  };
  const file = listed?.find(each => each.path === activePath);
  return (
    <Panes
      env={env}
      list={
        <>
          <header className="settings-panes__bar settings-panes__bar--tight">
            <button type="button" className="kit-button kit-button--ghost settings-panes__open" title={t('Open memory folder')} disabled={isOpening || directory === undefined} onClick={() => void openFolder()}>
              <Folder size={16} strokeWidth={1.75} aria-hidden />
              {t('Open folder')}
            </button>
          </header>
          <div className="settings-panes__scroll">
            {!files ? (
              Array.from({length: 3}, (_, block) => (
                <div key={block} className="settings-panes__rows">
                  <Skeleton width="75%" height={16} />
                  <Skeleton width="100%" height={12} />
                  <Skeleton width="67%" height={12} />
                </div>
              ))
            ) : files === 'failed' ? (
              <Failed title={t('Couldn’t load this page')} onRetry={retry} />
            ) : files.length ? (
              <Tree nodes={calendarTree(nodes)} open={activePath} hrefOf={path => `#/u/${env.accountId}/settings/memories/files?path=${encodeURIComponent(path)}`} onOpen={path => env.navigate('memories/files', {path})} />
            ) : null /* The page beside it says the memory is empty, once. */}
          </div>
        </>
      }
    >
      {!listed ? (
        files === 'failed' ? null : <PageLoading />
      ) : file ? (
        <FilePage key={file.path} env={env} file={file} onSaved={() => setAsked(asked + 1)} />
      ) : listed.length ? (
        <Note>{t('This memory file is no longer here.')}</Note>
      ) : (
        <div className="settings-empty settings-empty--plain">
          <p className="settings-empty__title">{t('No memories yet')}</p>
          <p className="settings-empty__description">{t('Aux keeps what it learns from your chats here, a little after each one ends. You can add notes of your own too, as Markdown files in the memory folder.')}</p>
          <button type="button" className="kit-button kit-button--outline" disabled={isOpening || directory === undefined} onClick={() => void openFolder()}>
            {t('Open folder')}
          </button>
        </div>
      )}
    </Panes>
  );
}

// ---- History

type HistoryPage = {entries: HistoryEntry[]; nextCursor?: string | null};

function EntryLine({entry}: {entry: HistoryEntry}) {
  return (
    <span className="settings-history__line">
      <time dateTime={entry.startedAt}>{dayjs(entry.startedAt).format('h:mm A')}</time>
      {entry.changes.length ? <span>{filesChanged(entry.changes.length)}</span> : null}
    </span>
  );
}

function Counts({added, removed}: {added: number; removed: number}) {
  return (
    <span className="settings-counts">
      <span data-kind="added">+{added}</span>
      <span data-kind="removed">-{removed}</span>
    </span>
  );
}

function EntryPage({env, entryId, isDreaming, onDream, onChanged}: {env: Env; entryId: string; isDreaming: boolean; onDream(): void; onChanged(openId: string): void}) {
  const {daemon, toaster} = env;
  const [loaded, setLoaded] = useState<HistoryEntry | 'failed'>();
  const [isAsking, setAsking] = useState(false);
  const [isReverting, setReverting] = useState(false);
  const [opened, setOpened] = useState<readonly string[]>([]);
  useEffect(() => {
    let isCurrent = true;
    setLoaded(undefined);
    void accountOf(env)
      .then(accountId => daemon.query('memory.getHistoryEntry', {accountId, historyEntryId: entryId}))
      .then(
        entry => (isCurrent ? setLoaded(entry as HistoryEntry) : undefined),
        () => (isCurrent ? setLoaded('failed') : undefined),
      );
    return () => void (isCurrent = false);
  }, [entryId]);
  if (loaded === undefined)
    return (
      <Note>
        <Spinner /> {t('Loading…')}
      </Note>
    );
  if (loaded === 'failed') return <Note isError>{t('Aux couldn’t open this entry. You can still browse the rest of the history.')}</Note>;
  const entry = loaded;
  const chat = entry.sessionId ? auxAddress(`/u/${env.accountId}/tasks/${entry.sessionId}`) : undefined;
  const revert = async () => {
    setReverting(true);
    try {
      const reverted = (await daemon.mutate('memory.revertHistoryEntry', {accountId: await accountOf(env), historyEntryId: entry.id})) as HistoryEntry;
      toaster.show({kind: 'success', title: t('Reverted {1} file(s).', reverted.changes.length)});
      onChanged(reverted.id);
    } catch (error) {
      toaster.show({kind: 'error', title: messageOf(error) || t('Could not revert this memory run.')});
    }
    setReverting(false);
  };
  const openInEditor = (path: string) => void accountOf(env).then(async accountId => daemon.mutate('meta.open', {accountId, path: `${(await daemon.query('memory.getDirectory', {accountId})) as string}/${path}`, mode: 'open'})).catch(error => toaster.show({kind: 'error', title: plainMessage(error, t('There was an error opening the memory file.'))}));
  const note = entryNote(entry);
  const summary = entry.result?.summary?.trim();
  const outcome = note ?? (summary && !/^(NONE|DONE)$/i.test(summary) ? summary : undefined);
  const said = conversation(entry);
  return (
    <>
      <header className="settings-panes__bar">
        {chat ? (
          <a className="settings-panes__title" href={chat}>
            {entryTitle(entry)}
          </a>
        ) : (
          <h2 className="settings-panes__title">{entryTitle(entry)}</h2>
        )}
        <span className="settings-panes__controls">
          <time className="settings-panes__when" dateTime={entry.startedAt} title={exactTime(entry.startedAt)}>
            <Clock size={14} strokeWidth={1.75} aria-hidden />
            {dayjs(entry.startedAt).fromNow()}
          </time>
          <span className="settings-panes__split">
            <button type="button" className="kit-button kit-button--outline" disabled={isDreaming} onClick={onDream}>
              {isDreaming ? <Spinner /> : null}
              {t('Review memory')}
            </button>
            <RowMenu
              label={t('More history actions')}
              trigger={{className: 'kit-button kit-button--outline kit-button--icon', icon: <ChevronDown size={16} strokeWidth={1.75} aria-hidden />}}
              actions={[
                {label: t('Revert'), isDisabled: !canRevert(entry) || isReverting, onPress: () => setAsking(true)},
                {label: t('Open session'), isDisabled: !chat, onPress: () => env.open(chat!)},
              ]}
            />
          </span>
        </span>
      </header>
      <div className="settings-panes__scroll settings-history">
        {outcome ? <p className="settings-history__note" role={entry.status === 'failed' ? 'alert' : undefined}>{outcome}</p> : null}
        {entry.changes.length ? (
          <section className="settings-history__card" aria-label={t('Changes')}>
            <header>
              {filesChanged(entry.changes.length)} <Counts {...totalsOf(entry)} />
            </header>
            {entry.changes.map(change => {
              const isOpen = opened.includes(change.path);
              return (
                <div key={change.path} className="settings-history__change">
                  <div className="settings-history__file">
                    <button type="button" className="settings-history__path" aria-expanded={isOpen} onClick={() => setOpened(isOpen ? opened.filter(path => path !== change.path) : [...opened, change.path])}>
                      <span title={change.path}>{memoryLabel(change.path)}</span>
                      <Counts {...countsOf(change)} />
                      <ChevronDown className="settings-history__chevron" data-open={isOpen || undefined} size={16} strokeWidth={1.75} aria-hidden />
                    </button>
                    <button type="button" className="kit-button kit-button--ghost kit-button--icon-xs settings-history__editor" aria-label={t('Open in editor')} title={t('Open in editor')} onClick={() => openInEditor(change.path)}>
                      <SquareArrowOutUpRight size={14} strokeWidth={1.75} aria-hidden />
                    </button>
                  </div>
                  {isOpen ? (
                    <pre className="settings-history__diff">
                      {diffLines(change).map((line, at) => (
                        <span key={at} data-mark={line.mark}>
                          {line.mark} {line.text}
                          {'\n'}
                        </span>
                      ))}
                    </pre>
                  ) : null}
                </div>
              );
            })}
          </section>
        ) : (
          <p className="settings-history__none">{t('No memory files changed.')}</p>
        )}
        {said.length ? (
          <details className="settings-history__disclosure">
            <summary><ChevronRight size={14} strokeWidth={1.75} aria-hidden />{t('Conversation')}</summary>
            <div className="settings-history__talk">
              <time className="settings-history__said" dateTime={dayjs(said[0]!.at ?? entry.startedAt).toISOString()}>
                {dayjs(said[0]!.at ?? entry.startedAt).format('h:mm A')}
              </time>
              {said.map((message, at) => (
                <div key={at} data-role={message.role}>
                  <Suspense fallback={<pre className="settings-skill-page__plain">{message.text}</pre>}>
                    <Markdown text={message.text} />
                  </Suspense>
                </div>
              ))}
            </div>
          </details>
        ) : null}
        <details className="settings-history__disclosure">
          <summary><ChevronRight size={14} strokeWidth={1.75} aria-hidden />{t('Run details')}</summary>
          <dl className="settings-history__details">
            {details(entry).map(([label, value]) => (
              <div key={label}>
                <dt>{label}</dt>
                <dd>{value}</dd>
              </div>
            ))}
          </dl>
        </details>
      </div>
      <Confirm
        question={isAsking ? {title: t('Revert this memory run?'), description: t('The files it changed go back to what they were before it.'), action: t('Revert')} : undefined}
        onAnswer={isConfirmed => {
          setAsking(false);
          if (isConfirmed) void revert();
        }}
      />
    </>
  );
}

export function MemoryHistory({env}: {env: Env}) {
  const {daemon, toaster} = env;
  const [entries, setEntries] = useState<HistoryEntry[]>();
  const [cursor, setCursor] = useState<string | null>();
  const [failure, setFailure] = useState(false);
  const [isLoadingMore, setLoadingMore] = useState(false);
  const [isDreaming, setDreaming] = useState(false);
  // The entry the address names, else the newest (V31).
  const chosen = env.query.get('entry') ?? env.query.get('historyEntryId') ?? entries?.[0]?.id;
  const page = async (from?: string) => (await daemon.query('memory.listHistory', {accountId: await accountOf(env), limit: HISTORY_PAGE, ...(from ? {cursor: from} : {})})) as HistoryPage;
  /** Counts the reads of the first page: an older page that answers after one belongs to the list before it, and is dropped. */
  const firstReads = useRef(0);
  const reread = () => {
    const mine = ++firstReads.current;
    return page().then(
      first => (mine === firstReads.current ? (setEntries(first.entries), setCursor(first.nextCursor), setFailure(false)) : undefined),
      () => (mine === firstReads.current ? setFailure(true) : undefined),
    );
  };
  useEffect(() => void reread(), []);
  const older = async () => {
    const reads = firstReads.current;
    setLoadingMore(true);
    await page(cursor!).then(
      next => (reads === firstReads.current ? (setEntries(before => [...(before ?? []), ...next.entries]), setCursor(next.nextCursor)) : undefined),
      error => toaster.show({kind: 'error', title: messageOf(error) || t('Could not load memory history.')}),
    );
    setLoadingMore(false);
  };
  const open = (id: string) => env.navigate('memories/histories', {entry: id});
  const dream = async () => {
    setDreaming(true);
    try {
      const entry = (await daemon.mutate('memory.runDreaming', {accountId: await accountOf(env), force: true})) as HistoryEntry;
      toaster.show({kind: 'success', title: t('Memory review complete'), description: entry.changes.length ? filesChanged(entry.changes.length) : t('No memory files changed.')});
      await reread();
      open(entry.id);
    } catch (error) {
      toaster.show({kind: 'error', title: messageOf(error) || t('Could not review memory.')});
    }
    setDreaming(false);
  };
  return (
    <Panes
      env={env}
      list={
        <div className="settings-panes__scroll settings-history__list">
          {failure ? (
            <Note isError>{t('Could not load memory history.')}</Note>
          ) : !entries ? (
            <Note>
              <Spinner />
            </Note>
          ) : !entries.length ? null /* The page beside it says the history is empty, once. */ : (
            byDay(entries, entry => historyDay(entry, Date.now())).map(day => (
              <section key={day.day}>
                <h3>{day.day}</h3>
                {day.entries.map(entry => (
                  <a key={entry.id} href={`#/u/${env.accountId}/settings/memories/histories?entry=${encodeURIComponent(entry.id)}`} aria-current={entry.id === chosen ? 'page' : undefined} onClick={event => (event.preventDefault(), open(entry.id))}>
                    <span className="settings-history__title">
                      <span title={entryTitle(entry)}>{entryTitle(entry)}</span>
                      {entry.status === 'failed' ? <Badge>{t('Failed')}</Badge> : null}
                      {entry.status === 'skipped' ? <Badge>{t('Skipped')}</Badge> : null}
                    </span>
                    <EntryLine entry={entry} />
                  </a>
                ))}
              </section>
            ))
          )}
          {entries?.length && cursor ? (
            <button type="button" className="kit-button kit-button--secondary kit-button--sm settings-history__more" disabled={isLoadingMore} onClick={() => void older()}>
              {t('Load more')}
            </button>
          ) : null}
        </div>
      }
    >
      {chosen ? (
        <EntryPage key={chosen} env={env} entryId={chosen} isDreaming={isDreaming} onDream={() => void dream()} onChanged={id => void reread().then(() => open(id))} />
      ) : entries && !entries.length && !failure ? (
        <div className="settings-empty settings-empty--plain">
          <p className="settings-empty__title">{t('No memory history yet')}</p>
          <p className="settings-empty__description">{t('Each time Aux saves, reviews or edits a memory, it’s listed here with what changed, and you can undo it.')}</p>
          <button type="button" className="kit-button kit-button--outline" disabled={isDreaming} onClick={() => void dream()}>
            {isDreaming ? <Spinner /> : null}
            {t('Review memory')}
          </button>
        </div>
      ) : (
        <Note>{t('Select a history entry to view its details.')}</Note>
      )}
    </Panes>
  );
}
