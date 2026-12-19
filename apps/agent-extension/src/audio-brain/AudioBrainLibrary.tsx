// Recordings Library for Transcribe & Record (Side Panel 340px + Full Page workbench).
// Implements Opus 5.5 Medium (#20, #62):
// - Search + single 28px Filter popover with kit-select/kit-checkbox (zero OS chrome)
// - Pinned always grouped first; static pin badge beside title at rest, hover/focus actions out of flow
// - Hairlineless rows, cross-recording FTS5 jump snippets, inline 5s Undo delete (zero modal)
import {RecordingRows} from './RecordingSkeleton.tsx';
import {
  ArrowLeft,
  ArrowUpRight,
  AudioLines,
  MessageSquare,
  Pin,
  Search,
  SlidersHorizontal,
  Trash2,
  X,
} from 'lucide-react';
import {useCallback, useEffect, useMemo, useRef, useState} from 'react';
import {Menu} from '../chat/composer/view/Menus.tsx';
import {t} from '../strings/t.ts';
import type {AudioBrainClient} from './api.ts';
import {
  formatClock,
  formatTimestamp,
  type AudioBrainKind,
  type AudioBrainSearchHit,
  type AudioBrainSession,
  type AudioBrainSort,
} from './types.ts';

export interface AudioBrainLibraryProps {
  surface: 'panel' | 'page';
  client: AudioBrainClient;
  selectedSessionId?: string | null;
  activeLiveSessionId?: string | null;
  refreshSignal?: number;
  onSelectSession(sessionId: string, focusSegmentId?: string | null): void;
  onBackToLive?(): void;
  onSwitchToChat?(): void;
  onOpenFullView?(): void;
  onClosePanel?(): void;
  onStartNew?(): void;
  onDeleted?(id: string): void;
}

type KindFilter = 'all' | 'meeting' | 'videos_all';

function kindLabel(kind: AudioBrainKind): string {
  switch (kind) {
    case 'meeting': return t('Meeting');
    case 'video': return t('Video');
    case 'podcast': return t('Podcast');
    case 'livestream': return t('Livestream');
    default: return t('Audio');
  }
}

function formatDateShort(ms: number): string {
  try {
    return new Intl.DateTimeFormat(undefined, {month: 'short', day: 'numeric'}).format(new Date(ms));
  } catch {
    return new Date(ms).toISOString().slice(0, 10);
  }
}

export function AudioBrainLibrary({
  surface,
  client,
  selectedSessionId = null,
  activeLiveSessionId = null,
  refreshSignal = 0,
  onSelectSession,
  onBackToLive,
  onSwitchToChat,
  onOpenFullView,
  onClosePanel,
  onStartNew,
  onDeleted,
}: AudioBrainLibraryProps) {
  const [sort, setSort] = useState<AudioBrainSort>('newest');
  const [kind, setKind] = useState<KindFilter>('all');
  const [pinnedOnly, setPinnedOnly] = useState(false);
  const [tag, setTag] = useState('');
  const [seriesId, setSeriesId] = useState('');
  const [query, setQuery] = useState('');
  const [debouncedQuery, setDebouncedQuery] = useState('');

  const [sessions, setSessions] = useState<AudioBrainSession[]>([]);
  const [hits, setHits] = useState<AudioBrainSearchHit[]>([]);
  const [tags, setTags] = useState<Array<{name: string; count: number}>>([]);
  const [series, setSeries] = useState<Array<{id: string; title: string; count: number}>>([]);
  const [loading, setLoading] = useState(true);
  const [total, setTotal] = useState(0);
  const [failure, setFailure] = useState('');
  const request = useRef(0);
  const afterDelete = useRef(onDeleted);
  afterDelete.current = onDeleted;

  // Pending deletes held for 5s inline Undo (never a blocking confirmation modal).
  const [pendingDelete, setPendingDelete] = useState<Map<string, AudioBrainSession>>(() => new Map());
  const deleteTimers = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());

  useEffect(() => {
    const id = setTimeout(() => setDebouncedQuery(query.trim()), 160);
    return () => clearTimeout(id);
  }, [query]);

  const reload = useCallback(async (offset = 0) => {
    const generation = ++request.current;
    setFailure('');
    setLoading(true);
    try {
      const [listRes, facetRes, searchRes] = await Promise.all([
        client.list({
          sort,
          pinFirst: true,
          kind,
          pinnedOnly,
          ...(tag ? {tag} : {}),
          ...(seriesId ? {seriesId} : {}),
          ...(debouncedQuery ? {query: debouncedQuery} : {}),
          offset, limit: 100,
        }),
        offset ? undefined : client.tags(),
        debouncedQuery && !offset
          ? client.search(debouncedQuery, {
              kind,
              limit: 40,
            })
          : Promise.resolve({hits: [] as AudioBrainSearchHit[]}),
      ]);
      if (generation !== request.current) return;
      setTotal(listRes.total);
      setSessions(prev => offset ? [...prev, ...listRes.sessions] : listRes.sessions);
      if (facetRes) {
        setTags(facetRes.tags);
        setSeries(facetRes.series);
        setHits(searchRes.hits);
      }
    } catch {
      if (generation === request.current) setFailure(t('Could not load recordings.'));
    } finally {
      if (generation === request.current) setLoading(false);
    }
  }, [client, sort, kind, pinnedOnly, tag, seriesId, debouncedQuery]);

  useEffect(() => {
    void reload();
    return () => { request.current++; };
  }, [reload, refreshSignal]);

  // Flush any pending deletes on unmount.
  useEffect(() => {
    return () => {
      for (const [id, timer] of deleteTimers.current) {
        clearTimeout(timer);
        void client.delete(id).catch(() => undefined);
      }
      deleteTimers.current.clear();
    };
  }, [client]);

  const activeFilterCount = useMemo(() => {
    let count = 0;
    if (sort !== 'newest') count++;
    if (kind !== 'all') count++;
    if (pinnedOnly) count++;
    if (tag) count++;
    if (seriesId) count++;
    return count;
  }, [sort, kind, pinnedOnly, tag, seriesId]);

  const clearFilters = () => {
    setSort('newest');
    setKind('all');
    setPinnedOnly(false);
    setTag('');
    setSeriesId('');
    setQuery('');
    setDebouncedQuery('');
  };

  const handlePinToggle = async (item: AudioBrainSession) => {
    const nextPinned = !item.pinned;
    setSessions(prev => prev.map(row => (row.id === item.id ? {...row, pinned: nextPinned} : row)));
    try {
      await client.updateSession(item.id, {pinned: nextPinned});
      void reload();
    } catch {
      setSessions(prev => prev.map(row => row.id === item.id ? item : row));
      setFailure(t('Could not update the recording.'));
    }
  };

  const handleQueueDelete = (item: AudioBrainSession) => {
    setPendingDelete(prev => {
      const next = new Map(prev);
      next.set(item.id, item);
      return next;
    });
    const timer = setTimeout(() => {
      deleteTimers.current.delete(item.id);
      setPendingDelete(prev => {
        const next = new Map(prev);
        next.delete(item.id);
        return next;
      });
      setSessions(prev => prev.filter(row => row.id !== item.id));
      void client.delete(item.id).then(() => {
        afterDelete.current?.(item.id);
        setTotal(prev => prev - 1);
      }).catch(() => setFailure(t('Could not delete the recording.')));
    }, 5000);
    deleteTimers.current.set(item.id, timer);
  };

  const handleUndoDelete = (sessionId: string) => {
    const timer = deleteTimers.current.get(sessionId);
    if (timer) {
      clearTimeout(timer);
      deleteTimers.current.delete(sessionId);
    }
    setPendingDelete(prev => {
      const next = new Map(prev);
      next.delete(sessionId);
      return next;
    });
  };

  const seriesNameOf = (id: string) => series.find(item => item.id === id)?.title || t('Series');

  const filterControls = (
    <>
      <div className="ab-filter-group">
        <label className="ab-filter-label" htmlFor="ab-sort-select">{t('Sort by')}</label>
        <select
          id="ab-sort-select"
          className="kit-select kit-select--sm"
          value={sort}
          onChange={event => setSort(event.target.value as AudioBrainSort)}
        >
          <option value="newest">{t('Newest')}</option>
          <option value="oldest">{t('Oldest')}</option>
          <option value="duration_desc">{t('Longest')}</option>
          <option value="duration_asc">{t('Shortest')}</option>
          <option value="title_asc">{t('Title (A–Z)')}</option>
        </select>
      </div>

      <div className="ab-filter-group">
        <label className="ab-filter-label" htmlFor="ab-kind-select">{t('Type')}</label>
        <select
          id="ab-kind-select"
          className="kit-select kit-select--sm"
          value={kind}
          onChange={event => setKind(event.target.value as KindFilter)}
        >
          <option value="all">{t('All recordings')}</option>
          <option value="meeting">{t('Meetings')}</option>
          <option value="videos_all">{t('Videos & audio')}</option>
        </select>
      </div>

      {tags.length > 0 ? (
        <div className="ab-filter-group">
          <label className="ab-filter-label" htmlFor="ab-tag-select">{t('Tag')}</label>
          <select
            id="ab-tag-select"
            className="kit-select kit-select--sm"
            value={tag}
            onChange={event => setTag(event.target.value)}
          >
            <option value="">{t('All tags')}</option>
            {tags.map(entry => (
              <option key={entry.name} value={entry.name}>#{entry.name} ({entry.count})</option>
            ))}
          </select>
        </div>
      ) : null}

      {series.length > 0 ? (
        <div className="ab-filter-group">
          <label className="ab-filter-label" htmlFor="ab-series-select">{t('Series')}</label>
          <select
            id="ab-series-select"
            className="kit-select kit-select--sm"
            value={seriesId}
            onChange={event => setSeriesId(event.target.value)}
          >
            <option value="">{t('All series')}</option>
            {series.map(entry => (
              <option key={entry.id} value={entry.id}>{entry.title} ({entry.count})</option>
            ))}
          </select>
        </div>
      ) : null}

      <label className="ab-mic-check" style={{paddingInline: 4}}>
        <input
          type="checkbox"
          className="kit-checkbox"
          checked={pinnedOnly}
          onChange={event => setPinnedOnly(event.target.checked)}
        />
        <span>{t('Pinned only')}</span>
      </label>

      {activeFilterCount > 0 ? (
        <button type="button" className="ab-link-btn" style={{alignSelf: 'flex-start', paddingInline: 4}} onClick={clearFilters}>
          {t('Clear filters')}
        </button>
      ) : null}
    </>
  );

  const hasChips = Boolean(tag || seriesId || kind !== 'all' || pinnedOnly);

  return (
    <div className="ab-root" data-surface={surface}>
      { }
      <header className="ab-header">
        {surface === 'panel' && onBackToLive ? (
          <button
            type="button"
            className="kit-button kit-button--ghost kit-button--icon-sm ab-icon-btn"
            aria-label={t('Back')}
            title={t('Back')}
            onClick={onBackToLive}
          >
            <ArrowLeft size={15} strokeWidth={1.75} aria-hidden />
          </button>
        ) : null}
        <div className="ab-title-wrap">
          <span className="chat-frame__title" style={{paddingInlineStart: surface === 'panel' && onBackToLive ? 0 : 4}}>
            {t('Recordings')}
          </span>
        </div>
        <div className="ab-controls">
          {surface === 'page' && onStartNew ? (
            <button type="button" className="kit-button kit-button--ghost kit-button--icon-sm ab-icon-btn" aria-label={t('Transcribe & Record')} title={t('Transcribe & Record')} onClick={onStartNew}>
              <AudioLines size={15} strokeWidth={1.75} aria-hidden />
            </button>
          ) : null}
          {activeLiveSessionId && onBackToLive ? (
            <button
              type="button"
              className="kit-button kit-button--ghost kit-button--xs kit-button--pill"
              onClick={onBackToLive}
            >
              <span className="ab-dot" style={{marginInlineEnd: 5}} aria-hidden />
              {t('Live')}
            </button>
          ) : null}
          {surface === 'panel' && onOpenFullView ? (
            <button
              type="button"
              className="kit-button kit-button--ghost kit-button--icon-sm ab-icon-btn"
              aria-label={t('Open full view')}
              title={t('Open full view')}
              onClick={onOpenFullView}
            >
              <ArrowUpRight size={15} strokeWidth={1.75} aria-hidden />
            </button>
          ) : null}
          {surface === 'panel' && onSwitchToChat ? (
            <button
              type="button"
              className="kit-button kit-button--ghost kit-button--icon-sm ab-icon-btn"
              aria-label={t('Switch to Chat')}
              title={t('Switch to Chat')}
              onClick={onSwitchToChat}
            >
              <MessageSquare size={15} strokeWidth={1.75} aria-hidden />
            </button>
          ) : null}
          {surface === 'panel' && onClosePanel ? (
            <button
              type="button"
              className="kit-button kit-button--ghost kit-button--icon-sm ab-icon-btn"
              aria-label={t('Close side panel')}
              title={t('Close side panel')}
              onClick={onClosePanel}
            >
              <X size={15} strokeWidth={1.75} aria-hidden />
            </button>
          ) : null}
        </div>
      </header>

      { }
      <div className="ab-lib-bar">
        <div className="ab-search-field">
          <Search size={14} strokeWidth={1.75} aria-hidden />
          <input
            type="search"
            value={query}
            placeholder={surface === 'page' ? t('Search recordings') : t('Search transcripts, notes, titles…')}
            title={t('Search transcripts, notes, titles…')}
            aria-label={t('Search recordings')}
            onChange={event => setQuery(event.target.value)}
          />
          {query ? (
            <button type="button" className="kit-button kit-button--ghost kit-button--icon-xs" aria-label={t('Clear search')} onClick={() => setQuery('')}>
              <X size={13} strokeWidth={1.75} aria-hidden />
            </button>
          ) : null}
        </div>

        <Menu
          label={t('Filter')}
          icon={SlidersHorizontal}
          isIconOnly={activeFilterCount === 0}
          detail={activeFilterCount > 0 ? String(activeFilterCount) : undefined}
          width={240}
          triggerClassName="kit-button kit-button--ghost kit-button--sm kit-button--pill ab-filter-trigger"
        >
          <div className="ab-filter-panel">{filterControls}</div>
        </Menu>
      </div>

      {/* Active dismissible filter chips row (only when non-default chips are active) */}
      {hasChips ? (
        <div className="ab-chips-row">
          {kind !== 'all' ? (
            <button type="button" className="ab-chip" onClick={() => setKind('all')}>
              <span>{kind === 'meeting' ? t('Meetings') : t('Videos & audio')}</span>
              <X size={11} strokeWidth={2} aria-hidden />
            </button>
          ) : null}
          {pinnedOnly ? (
            <button type="button" className="ab-chip" onClick={() => setPinnedOnly(false)}>
              <span>{t('Pinned')}</span>
              <X size={11} strokeWidth={2} aria-hidden />
            </button>
          ) : null}
          {tag ? (
            <button type="button" className="ab-chip" onClick={() => setTag('')}>
              <span>#{tag}</span>
              <X size={11} strokeWidth={2} aria-hidden />
            </button>
          ) : null}
          {seriesId ? (
            <button type="button" className="ab-chip" onClick={() => setSeriesId('')}>
              <span>{seriesNameOf(seriesId)}</span>
              <X size={11} strokeWidth={2} aria-hidden />
            </button>
          ) : null}
        </div>
      ) : null}

      {/* Scrollable Results / Recording List */}
      <div className="ab-body" aria-busy={loading}>
        {failure ? <div role="alert" className="ab-empty-inline">
          {failure} <button type="button" className="ab-link-btn" onClick={() => void reload()}>{t('Retry')}</button>
        </div> : null}
        {loading && !sessions.length ? <RecordingRows library /> : debouncedQuery ? (
          sessions.length === 0 && !loading ? (
            <div className="ab-empty-inline">
              <p style={{margin: '0 0 8px'}}>{t('No matching moments found.')}</p>
              <button type="button" className="ab-link-btn" onClick={() => setQuery('')}>{t('Clear search')}</button>
            </div>
          ) : (
            <div className="ab-lib-list">
              {sessions.flatMap(session => {
                const matches = hits.filter(hit => hit.sessionId === session.id);
                if (matches.length) return matches;
                return [{
                  sessionId: session.id, segmentId: null, fieldKind: 'title' as const, sessionTitle: session.title, speaker: null,
                  mediaTimeSec: null, elapsedMs: 0, spaceName: session.spaceName, snippet: session.summary?.overview || session.notesMarkdown,
                  startedAt: session.startedAt, sessionKind: session.kind, spaceId: session.spaceId, url: session.url, tabId: session.tabId, score: 0,
                }];
              }).map((hit, idx) => (
                <div
                  key={`${hit.sessionId}:${hit.segmentId ?? hit.fieldKind}:${idx}`}
                  className="ab-rec-row"
                  data-selected={selectedSessionId === hit.sessionId}
                >
                  <button
                    type="button"
                    className="ab-rec-row__main"
                    onClick={() => onSelectSession(hit.sessionId, hit.segmentId)}
                  >
                    <span className="ab-rec-row__title">
                      <span className="ab-rec-row__title-text">{hit.sessionTitle}</span>
                    </span>
                    <span className="ab-rec-row__meta">
                      <bdi dir="ltr">{hit.segmentId ? formatTimestamp(hit.mediaTimeSec, hit.elapsedMs) : formatDateShort(hit.startedAt)}</bdi>
                      {hit.speaker ? <span>· {hit.speaker}</span> : null}
                    </span>
                    <p className="ab-rec-row__preview">{hit.snippet}</p>
                  </button>
                </div>
              ))}
            </div>
          )
        ) : sessions.length === 0 && !loading ? (
          <div className="ab-empty-inline">
            <p style={{margin: '0 0 10px'}}>
              {activeFilterCount > 0 ? t('No recordings match your filters.') : t('No recordings yet.')}
            </p>
            {activeFilterCount > 0 ? (
              <button type="button" className="ab-link-btn" onClick={clearFilters}>{t('Clear filters')}</button>
            ) : surface === 'panel' && onStartNew ? (
              <button type="button" className="kit-button kit-button--default kit-button--sm kit-button--pill" onClick={onStartNew}>
                {t('Start recording')}
              </button>
            ) : null}
          </div>
        ) : (
          <div className="ab-lib-list">
            {sessions.map(item => {
              if (pendingDelete.has(item.id)) {
                return (
                  <div key={item.id} className="ab-undo-row" role="status">
                    <span className="ab-rec-row__title-text">{t('Deleted · {1}', item.title)}</span>
                    <button type="button" className="ab-link-btn" onClick={() => handleUndoDelete(item.id)}>
                      {t('Undo')}
                    </button>
                  </div>
                );
              }
              const isItemLive = item.status === 'recording' || item.status === 'paused';
              const preview = item.summary?.overview || item.notesMarkdown.trim();
              return (
                <div
                  key={item.id}
                  className="ab-rec-row"
                  data-selected={selectedSessionId === item.id}
                >
                  <button
                    type="button"
                    className="ab-rec-row__main"
                    onClick={() => onSelectSession(item.id)}
                  >
                    <span className="ab-rec-row__title">
                      {isItemLive ? (
                        <span className={`ab-dot${item.status === 'paused' ? ' ab-dot--paused' : ''}`} aria-hidden />
                      ) : null}
                      <span className="ab-rec-row__title-text">{item.title}</span>
                      {item.pinned ? (
                        <Pin size={11} fill="currentColor" strokeWidth={1.75} className="ab-pin-indicator" aria-hidden />
                      ) : null}
                    </span>
                    <span className="ab-rec-row__meta">
                      <span>{formatDateShort(item.startedAt)}</span>
                      <span>·</span>
                      <bdi dir="ltr">{formatClock(item.durationMs)}</bdi>
                      <span>·</span>
                      <span>{kindLabel(item.kind)}</span>
                    </span>
                    {preview ? <p className="ab-rec-row__preview">{preview}</p> : null}
                  </button>

                  <div className="ab-rec-row__actions">
                    <button
                      type="button"
                      className={`kit-button kit-button--ghost kit-button--icon-xs${item.pinned ? ' ab-pin-active' : ''}`}
                      aria-label={item.pinned ? t('Unpin recording') : t('Pin recording')}
                      title={item.pinned ? t('Unpin recording') : t('Pin recording')}
                      onClick={() => void handlePinToggle(item)}
                    >
                      <Pin size={13} fill={item.pinned ? 'currentColor' : 'none'} strokeWidth={1.75} aria-hidden />
                    </button>
                    <button
                      type="button"
                      className="kit-button kit-button--ghost kit-button--icon-xs"
                      aria-label={t('Delete recording')}
                      title={t('Delete recording')}
                      onClick={() => handleQueueDelete(item)}
                    >
                      <Trash2 size={13} strokeWidth={1.75} aria-hidden />
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
        {total > sessions.length && !failure ? (
          <button type="button" className="kit-button kit-button--ghost kit-button--sm" disabled={loading} onClick={() => void reload(sessions.length)}>
            {loading ? t('Loading…') : t('Load more')}
          </button>
        ) : null}
      </div>
    </div>
  );
}
