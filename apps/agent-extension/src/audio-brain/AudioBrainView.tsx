// Transcribe & Record (Silent Audio Brain) live & detail workbench for Side Panel (340px) and Full Page.
// Implements Opus 5.5 Medium (#20, #62) & owner (#34, #37) direction:
// - 2 chrome rows (~76px total), uniform 28px controls, shared --aux-recording token
// - Title Menu popover (Rename, Pin, Library, Mark moment, Copy/Export, Re-distill, Full view)
// - Row 2 swaps between Transcript/Notes/Summary and Search/Semantic Jump on ⌘F
// - A readable answer above the pinned prompt, with copy and handoff to Chat
import {
  ArrowLeft,
  AudioLines,
  ArrowUp,
  ArrowUpRight,
  Bookmark,
  Check,
  ChevronDown,
  ChevronUp,
  Copy,
  Download,
  Library,
  MessageSquare,
  Mic,
  MicOff,
  Pause,
  Pencil,
  Pin,
  PinOff,
  Play,
  RefreshCw,
  Search,
  Square,
  Star,
  Trash2,
  X,
} from 'lucide-react';
import {
  Fragment,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from 'react';
import {CopyButton} from '../chat/view/CopyButton.tsx';
import {Markdown, preloadMarkdown} from '../chat/view/Markdown.tsx';
import '../chat/view/markdown.css';
import {useRecordingNotes} from './use-recording-notes.ts';
import {Menu, useMenuClose} from '../chat/composer/view/Menus.tsx';
import {MenuShortcut, menuShortcutAttrs} from '../kit/menu-keys.ts';
import {t} from '../strings/t.ts';
import type {AudioBrainClient} from './api.ts';
import {
  buildFollowUpPrompt,
  buildLinearIssuesPrompt,
  buildSilentAskPrompt,
  formatClock,
  formatTimestamp,
  type AudioBrainActionItem,
  type AudioBrainBookmark,
  type AudioBrainSegment,
  type AudioBrainSessionDetail,
  type AudioBrainTabContext,
} from './types.ts';

export type AudioBrainInnerTab = 'transcript' | 'notes' | 'summary';

export interface InlineAskState {
  chatSessionId: string | null;
  question: string;
  answer: string;
  isStreaming: boolean;
  statusText?: string;
  error?: string;
  needsAttention?: boolean;
}

export interface AudioBrainViewProps {
  surface: 'panel' | 'page';
  client: AudioBrainClient;
  detail: AudioBrainSessionDetail | null;
  tabContext?: AudioBrainTabContext | null;
  sourcePicker?: {
    tabId: number | undefined;
    activeSessionId: string | null;
    render(starting: boolean): ReactNode;
  };
  hasLinear?: boolean;
  otherActiveSession?: {id: string; title: string} | null;
  stopNotice?: 'tab-closed' | 'navigated' | null;
  initialMicDenied?: boolean;
  focusSegmentId?: string | null;
  focusAskSignal?: number;
  inlineAsk?: InlineAskState | null;
  onSelectActiveSession?(sessionId: string): void;
  onAskInline?(question: string, fullPrompt: string, detail: AudioBrainSessionDetail): void;
  onDismissInlineAsk?(): void;
  onOpenChatSession?(chatSessionId: string): void;
  onLaunchChat?(prompt: string, spaceId: string | null): void;
  onOpenLibrary?(): void;
  onSwitchToChat?(): void;
  onOpenFullView?(sessionId: string): void;
  onOpenSettings?(path: string): void;
  onOpenUrl?(url: string): void;
  onClosePanel?(): void;
  onDetailUpdated?(next: AudioBrainSessionDetail): void;
  onStartRequested?(includeMic: boolean): Promise<{ok: boolean; micDenied?: boolean; error?: string}>;
  onNotify?(message: string, kind?: 'success' | 'error'): void;
}

interface SpeakerGroup {
  key: string;
  source: 'tab' | 'mic';
  speaker: string;
  segments: AudioBrainSegment[];
}

function groupBySpeaker(segments: readonly AudioBrainSegment[]): SpeakerGroup[] {
  const groups: SpeakerGroup[] = [];
  for (const seg of segments) {
    const prev = groups.at(-1);
    if (prev && prev.source === seg.source && prev.speaker === seg.speaker) {
      prev.segments.push(seg);
    } else {
      groups.push({key: seg.id, source: seg.source, speaker: seg.speaker, segments: [seg]});
    }
  }
  return groups;
}

function highlightQuery(text: string, query: string): ReactNode {
  const q = query.trim();
  if (!q) return text;
  const lower = text.toLowerCase();
  const needle = q.toLowerCase();
  const parts: ReactNode[] = [];
  let offset = 0;
  let idx = lower.indexOf(needle, offset);
  let key = 0;
  while (idx >= 0) {
    if (idx > offset) parts.push(text.slice(offset, idx));
    parts.push(<span key={key++} className="ab-highlight">{text.slice(idx, idx + needle.length)}</span>);
    offset = idx + needle.length;
    idx = lower.indexOf(needle, offset);
  }
  if (offset < text.length) parts.push(text.slice(offset));
  return parts;
}

function downloadMarkdown(filename: string, content: string) {
  const blob = new Blob([content], {type: 'text/markdown;charset=utf-8'});
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function TitleMenuItems({
  detail,
  isLive,
  surface,
  onStartRename,
  onTogglePin,
  onOpenLibrary,
  onMarkMoment,
  onCopySummary,
  onCopyTranscript,
  onExportMd,
  onRedistill,
  onOpenFullView,
}: {
  detail: AudioBrainSessionDetail;
  isLive: boolean;
  surface: 'panel' | 'page';
  onStartRename(): void;
  onTogglePin(): void;
  onOpenLibrary?(): void;
  onMarkMoment(): void;
  onCopySummary(): void;
  onCopyTranscript(): void;
  onExportMd(): void;
  onRedistill(): void;
  onOpenFullView?(): void;
}) {
  const close = useMenuClose();
  const act = (fn: () => void) => () => {
    close();
    fn();
  };
  return (
    <div className="kit-menu__keys">
      <button type="button" className="kit-menu__item" {...menuShortcutAttrs('r')} onClick={act(onStartRename)}>
        <Pencil size={15} strokeWidth={1.75} aria-hidden />
        <span className="kit-menu__name">{t('Rename recording')}</span>
        <MenuShortcut shortcutKey="r" />
      </button>
      <button type="button" className="kit-menu__item" {...menuShortcutAttrs('p')} onClick={act(onTogglePin)}>
        {detail.pinned ? <PinOff size={15} strokeWidth={1.75} aria-hidden /> : <Pin size={15} strokeWidth={1.75} aria-hidden />}
        <span className="kit-menu__name">{detail.pinned ? t('Unpin recording') : t('Pin recording')}</span>
        <MenuShortcut shortcutKey="p" />
      </button>
      {onOpenLibrary ? (
        <button type="button" className="kit-menu__item" {...menuShortcutAttrs('a')} onClick={act(onOpenLibrary)}>
          <Library size={15} strokeWidth={1.75} aria-hidden />
          <span className="kit-menu__name">{t('All recordings')}</span>
          <MenuShortcut shortcutKey="a" />
        </button>
      ) : null}
      <div className="kit-menu__divider" role="separator" />
      {isLive ? (
        <button type="button" className="kit-menu__item" {...menuShortcutAttrs('m')} onClick={act(onMarkMoment)}>
          <Bookmark size={15} strokeWidth={1.75} aria-hidden />
          <span className="kit-menu__name">{t('Mark key moment')}</span>
          <MenuShortcut shortcutKey="m" />
        </button>
      ) : null}
      {detail.summary ? (
        <button type="button" className="kit-menu__item" {...menuShortcutAttrs('s')} onClick={act(onCopySummary)}>
          <Copy size={15} strokeWidth={1.75} aria-hidden />
          <span className="kit-menu__name">{t('Copy summary')}</span>
          <MenuShortcut shortcutKey="s" />
        </button>
      ) : null}
      {detail.segments.length > 0 ? (
        <button type="button" className="kit-menu__item" {...menuShortcutAttrs('t')} onClick={act(onCopyTranscript)}>
          <Copy size={15} strokeWidth={1.75} aria-hidden />
          <span className="kit-menu__name">{t('Copy transcript')}</span>
          <MenuShortcut shortcutKey="t" />
        </button>
      ) : null}
      <button type="button" className="kit-menu__item" {...menuShortcutAttrs('e')} onClick={act(onExportMd)}>
        <Download size={15} strokeWidth={1.75} aria-hidden />
        <span className="kit-menu__name">{t('Export Markdown')}</span>
        <MenuShortcut shortcutKey="e" />
      </button>
      {!isLive && detail.segments.length > 0 ? (
        <button type="button" className="kit-menu__item" {...menuShortcutAttrs('d')} onClick={act(onRedistill)}>
          <RefreshCw size={15} strokeWidth={1.75} aria-hidden />
          <span className="kit-menu__name">{t('Re-distill summary')}</span>
          <MenuShortcut shortcutKey="d" />
        </button>
      ) : null}
      {surface === 'panel' && onOpenFullView ? (
        <>
          <div className="kit-menu__divider" role="separator" />
          <button type="button" className="kit-menu__item" {...menuShortcutAttrs('o')} onClick={act(onOpenFullView)}>
            <ArrowUpRight size={15} strokeWidth={1.75} aria-hidden />
            <span className="kit-menu__name">{t('Open full view')}</span>
            <MenuShortcut shortcutKey="o" />
          </button>
        </>
      ) : null}
    </div>
  );
}

export function AudioBrainView({
  surface,
  client,
  detail,
  tabContext,
  sourcePicker,
  hasLinear = false,
  otherActiveSession = null,
  stopNotice = null,
  initialMicDenied = false,
  focusSegmentId,
  focusAskSignal = 0,
  inlineAsk,
  onSelectActiveSession,
  onAskInline,
  onDismissInlineAsk,
  onOpenChatSession,
  onLaunchChat,
  onOpenLibrary,
  onSwitchToChat,
  onOpenFullView,
  onOpenSettings,
  onOpenUrl,
  onClosePanel,
  onDetailUpdated,
  onStartRequested,
  onNotify,
}: AudioBrainViewProps) {
  const isRecording = detail?.status === 'recording';
  const isPaused = detail?.status === 'paused';
  const isDistilling = detail?.status === 'distilling';
  const isLive = isRecording || isPaused;

  const [tab, setTab] = useState<AudioBrainInnerTab>(() => (detail && !isLive && detail.summary ? 'summary' : 'transcript'));
  const [summaryBadge, setSummaryBadge] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [matchCursor, setMatchCursor] = useState(0);
  const [highlightedSegmentId, setHighlightedSegmentId] = useState<string | null>(focusSegmentId ?? null);
  const [isJumping, setIsJumping] = useState(false);

  const [renamingTitle, setRenamingTitle] = useState(false);
  const [titleDraft, setTitleDraft] = useState('');
  const [editingSpeaker, setEditingSpeaker] = useState<'tab' | 'mic' | null>(null);
  const [speakerDraft, setSpeakerDraft] = useState('');

  const notes = useRecordingNotes(client, detail, onDetailUpdated, onNotify);
  const [addingTag, setAddingTag] = useState(false);
  const [newTagDraft, setNewTagDraft] = useState('');

  const [askText, setAskText] = useState('');
  const [includeMicIdle, setIncludeMicIdle] = useState(false);
  const [startingIdle, setStartingIdle] = useState(false);
  const [startError, setStartError] = useState<string | null>(null);

  const [micDenied, setMicDenied] = useState(initialMicDenied);
  const [dismissedStopNotice, setDismissedStopNotice] = useState(false);
  const [momentsTipDismissed, setMomentsTipDismissed] = useState(() => {
    try {
      return localStorage.getItem('aux:ab:moments-tip-dismissed') === '1';
    } catch {
      return false;
    }
  });
  const [noAudioNotice, setNoAudioNotice] = useState(false);
  const [memoryBanner, setMemoryBanner] = useState<{spaceName: string; historyId: string | null} | null>(null);
  const [memoryUndone, setMemoryUndone] = useState(false);
  const [clockNow, setClockNow] = useState(() => Date.now());
  const [isScrolledUp, setIsScrolledUp] = useState(false);

  const bodyRef = useRef<HTMLDivElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const searchTrigger = useRef<HTMLButtonElement>(null);
  const searchRequest = useRef(0);
  const notesRef = useRef<HTMLTextAreaElement>(null);
  const askInputRef = useRef<HTMLTextAreaElement>(null);
  const prevSessionIdRef = useRef<string | null>(detail?.id ?? null);
  const prevStatusRef = useRef<string | null>(detail?.status ?? null);

  // Sync local state when switching recordings.
  useEffect(() => {
    const nextId = detail?.id ?? null;
    if (nextId !== prevSessionIdRef.current) {
      prevSessionIdRef.current = nextId;
      searchRequest.current++;
      setIsJumping(false);
      setHighlightedSegmentId(null);
      setAskText('');
      setSearchOpen(false);
      setSearchQuery('');
      setMatchCursor(0);
      setSummaryBadge(false);
      setMemoryBanner(null);
      setMemoryUndone(false);
      setMicDenied(initialMicDenied);
      setDismissedStopNotice(false);
      setNoAudioNotice(false);
      setAddingTag(false);
      setRenamingTitle(false);
      setEditingSpeaker(null);
      if (focusSegmentId) {
        setTab('transcript');
        setHighlightedSegmentId(focusSegmentId);
      } else if (detail && detail.status === 'completed' && detail.summary) {
        setTab('summary');
      } else {
        setTab('transcript');
      }
    }
  }, [detail?.id, detail?.status, detail?.summary, detail?.notesMarkdown, focusSegmentId]);

  // Focus target segment when navigating from Library search hit.
  useEffect(() => {
    if (!focusSegmentId) return;
    setTab('transcript');
    setHighlightedSegmentId(focusSegmentId);
  }, [focusSegmentId]);

  // Transition Live -> Distilling / Completed per Opus #20:
  // If focus is inside Notes editor, badge Summary instead of stealing focus!
  useEffect(() => {
    const prev = prevStatusRef.current;
    const curr = detail?.status ?? null;
    prevStatusRef.current = curr;
    if (!detail) return;
    if ((prev === 'recording' || prev === 'paused') && (curr === 'distilling' || curr === 'completed')) {
      const notesFocused = document.activeElement === notesRef.current;
      if (notesFocused) {
        setSummaryBadge(true);
      } else {
        setTab('summary');
        setSummaryBadge(false);
      }
    }
    if (prev !== 'completed' && curr === 'completed' && detail.memorySavedPath) {
      setMemoryBanner({
        spaceName: detail.spaceName || t('this Space'),
        historyId: detail.memoryHistoryId,
      });
      setMemoryUndone(false);
    }
  }, [detail?.status, detail?.memorySavedPath, detail?.memoryHistoryId, detail?.spaceName]);

  // Live 1-second timer tick only while actively recording.
  useEffect(() => {
    if (!isRecording) return;
    const id = setInterval(() => setClockNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, [isRecording]);

  // Inline ~30s no-audio notice if recording has 0 segments & 0 partials.
  useEffect(() => {
    if (!isRecording || !detail) {
      setNoAudioNotice(false);
      return;
    }
    if (detail.segments.length > 0 || detail.partials.length > 0) {
      setNoAudioNotice(false);
      return;
    }
    const elapsed = Date.now() - detail.startedAt;
    if (elapsed >= 30_000) {
      setNoAudioNotice(true);
      return;
    }
    const timer = setTimeout(() => setNoAudioNotice(true), 30_000 - elapsed);
    return () => clearTimeout(timer);
  }, [isRecording, detail?.id, detail?.startedAt, detail?.segments.length, detail?.partials.length]);

  // External ⌃⇧A shortcut focuses docked Ask Aux input cleanly.
  useEffect(() => {
    if (focusAskSignal > 0) {
      askInputRef.current?.focus();
    }
  }, [focusAskSignal]);

  // Panel-local ⌘F / Ctrl+F opens Row 2 search bar.
  useEffect(() => {
    if (!detail) return;
    const onKey = (event: globalThis.KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'f') {
        event.preventDefault();
        setSearchOpen(true);
        setTimeout(() => searchInputRef.current?.focus(), 0);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [detail]);

  // Keep transcript auto-scrolled to live tail unless scrolled up.
  useEffect(() => {
    if (tab !== 'transcript' || !isLive || isScrolledUp || highlightedSegmentId) return;
    const node = bodyRef.current;
    if (node) node.scrollTop = node.scrollHeight;
  }, [detail?.segments.length, detail?.partials.length, tab, isLive, isScrolledUp, highlightedSegmentId]);

  // Scroll highlighted segment into view whenever it changes.
  useEffect(() => {
    if (!highlightedSegmentId || tab !== 'transcript') return;
    const node = bodyRef.current?.querySelector<HTMLElement>(`[data-seg-id="${CSS.escape(highlightedSegmentId)}"]`);
    node?.scrollIntoView({block: 'center', behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth'});
  }, [highlightedSegmentId, tab, detail?.id]);

  const speakerGroups = useMemo(() => groupBySpeaker(detail?.segments ?? []), [detail?.segments]);
  const bookmarkedSegmentIds = useMemo(() => {
    const map = new Map<string, AudioBrainBookmark>();
    for (const bm of detail?.bookmarks ?? []) {
      if (bm.segmentId) map.set(bm.segmentId, bm);
    }
    return map;
  }, [detail?.bookmarks]);

  const matchedSegments = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q || !detail) return [] as AudioBrainSegment[];
    return detail.segments.filter(seg => seg.text.toLowerCase().includes(q) || seg.speaker.toLowerCase().includes(q));
  }, [detail, searchQuery]);

  const clampedMatchIdx = matchedSegments.length > 0 ? Math.min(matchCursor, matchedSegments.length - 1) : 0;

  const jumpToSegment = useCallback(async (seg: Pick<AudioBrainSegment, 'id' | 'mediaTimeSec' | 'elapsedMs'>, alsoSeekMedia = true) => {
    if (!detail) return;
    setTab('transcript');
    setHighlightedSegmentId(seg.id);
    if (!alsoSeekMedia) return;
    if (typeof seg.mediaTimeSec === 'number' && Number.isFinite(seg.mediaTimeSec)) {
      const res = await client.seek(detail.id, seg.mediaTimeSec, true).catch(() => null);
      if (res && !res.ok && res.timestampUrl) {
        onOpenUrl?.(res.timestampUrl);
      }
    }
  }, [client, detail, onOpenUrl]);

  const changeSearch = (value: string) => {
    searchRequest.current++;
    setIsJumping(false);
    setSearchQuery(value);
    setMatchCursor(0);
    setHighlightedSegmentId(null);
    if (value.trim()) setTab('transcript');
  };
  const closeSearch = () => {
    changeSearch('');
    setSearchOpen(false);
    requestAnimationFrame(() => searchTrigger.current?.focus({preventScroll: true}));
  };
  const stepMatch = (direction: number) => {
    const count = matchedSegments.length;
    if (!count) return;
    const index = (clampedMatchIdx + direction + count) % count;
    setMatchCursor(index);
    const target = matchedSegments[index];
    if (target) void jumpToSegment(target, false);
  };

  // A live transcript keeps appending. Only move when the selected hit changes.
  const matchId = searchOpen ? matchedSegments[clampedMatchIdx]?.id : undefined;
  useEffect(() => {
    if (matchId) setHighlightedSegmentId(matchId);
  }, [matchId, searchQuery]);

  const handleSearchKeyDown = async (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      closeSearch();
    } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      stepMatch(event.key === 'ArrowDown' ? 1 : -1);
    } else if (event.key === 'Enter' && searchQuery.trim() && detail) {
      event.preventDefault();
      if (isJumping) return;
      const request = ++searchRequest.current;
      setIsJumping(true);
      try {
        const res = await client.semanticJump(detail.id, searchQuery.trim(), {seek: true, play: true, limit: 5});
        if (request !== searchRequest.current) return;
        const best = res.matches[0];
        if (best) {
          setTab('transcript');
          setHighlightedSegmentId(best.segmentId);
        } else {
          onNotify?.(t('No matching moment found'));
        }
      } catch (error) {
        if (request === searchRequest.current) onNotify?.(error instanceof Error ? error.message : t('No matching moment found'), 'error');
      } finally {
        if (request === searchRequest.current) setIsJumping(false);
      }
    }
  };

  const handleToggleMic = async () => {
    if (!detail || detail.tabId === null) return;
    const next = !detail.micEnabled;
    const res = await client.setMic(detail.tabId, next);
    if (!res.ok) {
      setMicDenied(true);
      return;
    }
    setMicDenied(false);
    onDetailUpdated?.({...detail, micEnabled: res.enabled});
  };

  const handlePauseResume = async () => {
    if (!detail || detail.tabId === null) return;
    if (isPaused) {
      await client.resumeTab(detail.tabId);
      onDetailUpdated?.({...detail, status: 'recording'});
    } else {
      await client.pauseTab(detail.tabId);
      onDetailUpdated?.({...detail, status: 'paused'});
    }
  };

  const handleStop = async () => {
    if (!detail || detail.tabId === null) return;
    await client.stopTab(detail.tabId);
  };

  const handleToggleStar = async (seg: AudioBrainSegment) => {
    if (!detail) return;
    const existing = bookmarkedSegmentIds.get(seg.id);
    if (existing) {
      await client.removeBookmark(detail.id, existing.id);
      onDetailUpdated?.({
        ...detail,
        bookmarks: detail.bookmarks.filter(b => b.id !== existing.id),
        bookmarkCount: Math.max(0, detail.bookmarkCount - 1),
      });
    } else {
      const {bookmark} = await client.addBookmark(detail.id, {
        segmentId: seg.id,
        elapsedMs: seg.elapsedMs,
        mediaTimeSec: seg.mediaTimeSec,
        label: seg.text.slice(0, 72),
        excerpt: seg.text.slice(0, 200),
      });
      onDetailUpdated?.({
        ...detail,
        bookmarks: [...detail.bookmarks, bookmark],
        bookmarkCount: detail.bookmarkCount + 1,
      });
    }
  };

  const handleMarkMoment = async () => {
    if (!detail) return;
    if (isLive && detail.tabId !== null) {
      const res = await client.markMoment(detail.tabId);
      if (res.bookmark) {
        onDetailUpdated?.({
          ...detail,
          bookmarks: [...detail.bookmarks, res.bookmark],
          bookmarkCount: detail.bookmarkCount + 1,
        });
        onNotify?.(t('Key moment marked'));
      }
      return;
    }
    const lastSeg = detail.segments.at(-1);
    const {bookmark} = await client.addBookmark(detail.id, {
      segmentId: lastSeg?.id ?? null,
      elapsedMs: lastSeg?.elapsedMs ?? detail.durationMs,
      mediaTimeSec: lastSeg?.mediaTimeSec ?? null,
      label: t('Key moment'),
      excerpt: lastSeg?.text.slice(0, 180) ?? '',
    });
    onDetailUpdated?.({
      ...detail,
      bookmarks: [...detail.bookmarks, bookmark],
      bookmarkCount: detail.bookmarkCount + 1,
    });
  };

  const handleCommitTitleRename = async () => {
    if (!detail) return;
    const next = titleDraft.trim();
    setRenamingTitle(false);
    if (!next || next === detail.title) return;
    const {session} = await client.updateSession(detail.id, {title: next});
    onDetailUpdated?.({...detail, ...session});
  };

  const handleCommitSpeakerRename = async (source: 'tab' | 'mic') => {
    if (!detail) return;
    const next = speakerDraft.trim();
    setEditingSpeaker(null);
    if (!next || next === detail.speakerLabels[source]) return;
    const {session} = await client.updateSession(detail.id, {speakerLabels: {[source]: next}});
    onDetailUpdated?.({
      ...detail,
      ...session,
      segments: detail.segments.map(seg => (seg.source === source ? {...seg, speaker: next} : seg)),
    });
  };

  const handleCopyMarkdown = async (mode: 'summary' | 'transcript') => {
    if (!detail) return;
    const {markdown} = await client.exportMarkdown(detail.id, mode);
    await navigator.clipboard.writeText(markdown);
    onNotify?.(mode === 'summary' ? t('Summary copied') : t('Transcript copied'));
  };

  const handleExportMd = async () => {
    if (!detail) return;
    const {filename, markdown} = await client.exportMarkdown(detail.id, 'full');
    downloadMarkdown(filename, markdown);
    onNotify?.(t('Exported Markdown'));
  };

  const handleRedistill = async () => {
    if (!detail) return;
    setTab('summary');
    onDetailUpdated?.({...detail, status: 'distilling'});
    try {
      await notes.flush();
      const res = await client.distill(detail.id);
      onDetailUpdated?.({...detail, ...res.session, summary: res.summary});
    } catch (error) {
      onDetailUpdated?.(detail);
      onNotify?.(error instanceof Error ? error.message : t('Could not summarize the recording.'), 'error');
    }
  };

  const handleAddTag = async () => {
    setAddingTag(false);
    if (!detail) return;
    const tag = newTagDraft.trim().toLowerCase().replace(/\s+/g, '-');
    setNewTagDraft('');
    if (!tag || detail.tags.includes(tag)) return;
    const {session} = await client.updateSession(detail.id, {tags: [...detail.tags, tag]});
    onDetailUpdated?.({...detail, ...session});
  };

  const handleRemoveTag = async (tag: string) => {
    if (!detail) return;
    const {session} = await client.updateSession(detail.id, {tags: detail.tags.filter(item => item !== tag)});
    onDetailUpdated?.({...detail, ...session});
  };

  const handleAskSubmit = () => {
    if (!detail) return;
    const q = askText.trim();
    if (!q) return;
    void preloadMarkdown();
    const prompt = buildSilentAskPrompt(q, {...detail, notesMarkdown: notes.value});
    setAskText('');
    if (onAskInline) {
      onAskInline(q, prompt, detail);
    } else {
      onLaunchChat?.(prompt, detail.spaceId);
    }
  };

  const handleUndoMemory = async () => {
    if (!memoryBanner?.historyId) return;
    const ok = await client.revertMemoryEntry(memoryBanner.historyId);
    if (ok) {
      setMemoryUndone(true);
      setMemoryBanner(null);
      onNotify?.(t('Removed from Space memory'));
    }
  };

  useEffect(() => { setStartError(null); }, [sourcePicker?.tabId]);

  const handleStartIdle = async () => {
    if (!onStartRequested || startingIdle) return;
    setStartingIdle(true);
    setStartError(null);
    try {
      const res = await onStartRequested(includeMicIdle);
      if (res.micDenied) setMicDenied(true);
      if (!res.ok) setStartError(res.error || t('Could not start on-device audio capture.'));
    } finally {
      setStartingIdle(false);
    }
  };

  // ---- Idle / First-Run Surface (no active or selected recording) ----
  if (!detail) {
    const liveId = sourcePicker?.activeSessionId;
    const hint = tabContext?.meetingHint;
    const hintTitle = hint?.calendarEvent?.title || (sourcePicker ? t('Transcribe & Record') : hint?.suggestedTitle);
    const attendees = hint?.calendarEvent?.attendees ?? [];
    const caps = tabContext?.nativeCapabilities;
    const speechDenied = caps?.speechAuthorized === 'denied' || caps?.speechAuthorized === 'restricted';
    const onDeviceUnavailable = caps?.onDeviceSupported === false;
    return (
      <div className="ab-root" data-surface={surface}>
        {surface === 'panel' ? (
          <header className="ab-header">
            <div className="ab-title-wrap">
              <span className="chat-frame__title" style={{paddingInlineStart: 4}}>{t('Transcribe & Record')}</span>
            </div>
            <div className="ab-controls">
              {onSwitchToChat ? (
                <button type="button" className="kit-button kit-button--ghost kit-button--icon-sm ab-icon-btn" title={t('Switch to Chat')} aria-label={t('Switch to Chat')} onClick={onSwitchToChat}>
                  <MessageSquare size={15} strokeWidth={1.75} aria-hidden />
                </button>
              ) : null}
              {onClosePanel ? (
                <button type="button" className="kit-button kit-button--ghost kit-button--icon-sm ab-icon-btn" title={t('Close side panel')} aria-label={t('Close side panel')} onClick={onClosePanel}>
                  <X size={15} strokeWidth={1.75} aria-hidden />
                </button>
              ) : null}
            </div>
          </header>
        ) : null}

        {otherActiveSession ? (
          <div className="ab-banner" role="status">
            <span className="ab-dot" aria-hidden />
            <span className="ab-banner__text">{t('Recording on another tab · {1}', otherActiveSession.title)}</span>
            {onSelectActiveSession ? (
              <button type="button" className="ab-banner__action" onClick={() => onSelectActiveSession(otherActiveSession.id)}>
                {t('View')}
              </button>
            ) : null}
          </div>
        ) : speechDenied ? (
          <div className="ab-banner" role="status">
            <span className="ab-banner__text">{t('Speech Recognition is off in System Settings.')}</span>
            {onOpenUrl ? (
              <button type="button" className="ab-banner__action" onClick={() => onOpenUrl('x-apple.systempreferences:com.apple.preference.security?Privacy_SpeechRecognition')}>
                {t('Open Settings')}
              </button>
            ) : null}
          </div>
        ) : onDeviceUnavailable ? (
          <div className="ab-banner" role="status">
            <span className="ab-banner__text">{t('On-device speech model needs download in System Settings.')}</span>
            {onOpenUrl ? (
              <button type="button" className="ab-banner__action" onClick={() => onOpenUrl('x-apple.systempreferences:com.apple.Keyboard-Settings.extension')}>
                {t('Open Settings')}
              </button>
            ) : null}
          </div>
        ) : null}

        <div className="ab-idle">
          <span className="aux-idle-mark" aria-hidden />
          {hintTitle ? <h2 className="ab-idle__title">{hintTitle}</h2> : null}
          {attendees.length > 0 ? (
            <p className="ab-idle__desc">{attendees.slice(0, 4).join(', ')}</p>
          ) : null}
          <p className="ab-idle__desc">
            {t('Transcribe this tab privately on your Mac. No bot joins the call.')}
          </p>
          <div className="ab-idle__setup">
            {sourcePicker?.render(startingIdle)}
            <div className="ab-idle__actions">
              {liveId && onSelectActiveSession ? (
                <button type="button" className="kit-button kit-button--default kit-button--sm kit-button--pill" onClick={() => onSelectActiveSession(liveId)}>
                  {t('Jump to live')}
                </button>
              ) : onStartRequested ? (
                <>
                  <label className="ab-mic-check">
                    <input
                      type="checkbox"
                      className="kit-checkbox"
                      disabled={startingIdle}
                      checked={includeMicIdle}
                      onChange={event => setIncludeMicIdle(event.target.checked)}
                    />
                    <span>{t('Include my microphone')}</span>
                  </label>
                  <button
                    type="button"
                    className="kit-button kit-button--default kit-button--sm kit-button--pill"
                    disabled={startingIdle || speechDenied || (sourcePicker && sourcePicker.tabId === undefined)}
                    onClick={() => void handleStartIdle()}
                  >
                    {startingIdle ? t('Starting…') : t('Start recording')}
                  </button>
                </>
              ) : null}
            </div>
          </div>
          {startError ? <p className="ab-idle__desc" role="alert">{startError}</p> : null}
          {onOpenLibrary ? (
            <button type="button" className={surface === 'page' ? 'ab-link-btn ab-back' : 'ab-link-btn'} onClick={onOpenLibrary}>
              {t('Browse recordings')}
            </button>
          ) : null}
        </div>
      </div>
    );
  }

  const displayElapsedMs = isRecording
    ? Math.max(detail.durationMs, clockNow - detail.startedAt)
    : detail.durationMs;
  const actionCount = detail.summary?.actionItems.length ?? 0;
  const usedExtractive = detail.summary?.model === 'local-extractive';

  return (
    <div className="ab-root" data-surface={surface}>
      {/* Row 1 (40px): status glyph (only while live/paused) + title popover + timer + Mic/Pause/Stop + Chat/Close */}
      <header className="ab-header">
        {surface === 'page' && onOpenLibrary ? (
          <button type="button" className="kit-button kit-button--ghost kit-button--icon-sm ab-back" aria-label={t('Back to recordings')} onClick={onOpenLibrary}><ArrowLeft size={15} aria-hidden /></button>
        ) : null}
        {isLive ? (
          <span className="ab-status-glyph" aria-hidden>
            {isRecording ? (
              <span className="ab-dot ab-dot--once" />
            ) : (
              <span className="ab-dot ab-dot--paused" />
            )}
          </span>
        ) : null}

        <div className="ab-title-wrap">
          {renamingTitle ? (
            <input
              type="text"
              className="ab-title-input"
              value={titleDraft}
              autoFocus
              aria-label={t('Recording title')}
              onChange={event => setTitleDraft(event.target.value)}
              onBlur={() => void handleCommitTitleRename()}
              onKeyDown={event => {
                if (event.key === 'Enter') void handleCommitTitleRename();
                if (event.key === 'Escape') setRenamingTitle(false);
              }}
            />
          ) : (
            <Menu
              label={detail.title}
              width={220}
              triggerClassName="kit-button kit-button--ghost kit-button--sm chat-frame__menu"
            >
              <TitleMenuItems
                detail={detail}
                isLive={isLive}
                surface={surface}
                onStartRename={() => {
                  setTitleDraft(detail.title);
                  setRenamingTitle(true);
                }}
                onTogglePin={() => void client.updateSession(detail.id, {pinned: !detail.pinned}).then(({session}) => onDetailUpdated?.({...detail, ...session}))}
                {...(onOpenLibrary ? {onOpenLibrary} : {})}
                onMarkMoment={() => void handleMarkMoment()}
                onCopySummary={() => void handleCopyMarkdown('summary')}
                onCopyTranscript={() => void handleCopyMarkdown('transcript')}
                onExportMd={() => void handleExportMd()}
                onRedistill={() => void handleRedistill()}
                {...(onOpenFullView ? {onOpenFullView: () => onOpenFullView(detail.id)} : {})}
              />
            </Menu>
          )}
        </div>

        <span className="ab-timer" aria-live="off">
          {isPaused ? t('Paused') : <bdi dir="ltr">{formatClock(displayElapsedMs)}</bdi>}
        </span>

        <div className="ab-controls">
          {isLive ? (
            <>
              <button
                type="button"
                className="kit-button kit-button--ghost kit-button--icon-sm ab-icon-btn"
                data-active={detail.micEnabled}
                aria-pressed={detail.micEnabled}
                aria-label={detail.micEnabled ? t('Mute my microphone') : t('Include my microphone')}
                title={detail.micEnabled ? t('Mute my microphone') : t('Include my microphone')}
                onClick={() => void handleToggleMic()}
              >
                {detail.micEnabled ? <Mic size={15} strokeWidth={1.75} aria-hidden /> : <MicOff size={15} strokeWidth={1.75} aria-hidden />}
              </button>
              <button
                type="button"
                className="kit-button kit-button--ghost kit-button--icon-sm ab-icon-btn ab-unmirrored"
                aria-label={isPaused ? t('Resume recording') : t('Pause recording')}
                title={isPaused ? t('Resume recording') : t('Pause recording')}
                onClick={() => void handlePauseResume()}
              >
                {isPaused ? <Play size={14} strokeWidth={1.75} aria-hidden /> : <Pause size={14} strokeWidth={1.75} aria-hidden />}
              </button>
              <button
                type="button"
                className="kit-button kit-button--ghost kit-button--icon-sm ab-icon-btn ab-icon-btn--stop"
                aria-label={t('Stop recording')}
                title={t('Stop recording')}
                onClick={() => void handleStop()}
              >
                <Square size={13} fill="currentColor" strokeWidth={1.5} aria-hidden />
              </button>
            </>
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

      {/* Row 2 (36px): Segmented control OR swapped Search/Jump bar */}
      <div className="ab-subbar">
        {searchOpen ? (
          <div className="ab-search-field">
            <Search size={14} strokeWidth={1.75} aria-hidden />
            <input
              ref={searchInputRef}
              type="search"
              value={searchQuery}
              placeholder={t('Search or jump to topic…')}
              aria-label={t('Search transcript or jump to topic')}
              onChange={event => changeSearch(event.target.value)}
              onKeyDown={event => void handleSearchKeyDown(event)}
            />
            {searchQuery.trim() ? (
              <span className="ab-search-count" role="status">
                {isJumping ? t('Jumping…') : <bdi dir="ltr">
                  {matchedSegments.length ? t('{1} of {2}', clampedMatchIdx + 1, matchedSegments.length) : '0'}
                </bdi>}
              </span>
            ) : null}
            {matchedSegments.length > 1 ? (
              <div className="ab-search-steps">
                <button type="button" aria-label={t('Previous match')} title={t('Previous match')} onClick={() => stepMatch(-1)}>
                  <ChevronUp size={15} aria-hidden />
                </button>
                <button type="button" aria-label={t('Next match')} title={t('Next match')} onClick={() => stepMatch(1)}>
                  <ChevronDown size={15} aria-hidden />
                </button>
              </div>
            ) : null}
            <button type="button" aria-label={t('Close search')} title={t('Close search')} onClick={closeSearch}>
              <X size={13} strokeWidth={1.75} aria-hidden />
            </button>
          </div>
        ) : (
          <>
            <div className="ab-segments" role="tablist" aria-label={t('Recording views')}>
              {(['transcript', 'notes', 'summary'] as const).map(id => {
                const label = id === 'transcript' ? t('Transcript') : id === 'notes' ? t('Notes') : t('Summary');
                return (
                  <button
                    key={id}
                    type="button"
                    role="tab"
                    className="ab-segment"
                    aria-selected={tab === id}
                    onClick={() => {
                      setTab(id);
                      if (id === 'summary') setSummaryBadge(false);
                    }}
                  >
                    <span>{label}</span>
                    {id === 'summary' && summaryBadge ? <span className="ab-segment__dot" aria-hidden /> : null}
                  </button>
                );
              })}
            </div>
            <button
              type="button"
              className="kit-button kit-button--ghost kit-button--icon-sm ab-icon-btn"
              ref={searchTrigger}
              aria-label={t('Search or jump')}
              title={t('Search or jump (⌘F)')}
              onClick={() => {
                setSearchOpen(true);
                setTimeout(() => searchInputRef.current?.focus(), 0);
              }}
            >
              <Search size={15} strokeWidth={1.75} aria-hidden />
            </button>
          </>
        )}
      </div>

      {/* Single contextual inline banner when relevant */}
      {micDenied && isLive && !detail.micEnabled && !stopNotice ? (
        <div className="ab-banner" role="status">
          <MicOff size={14} strokeWidth={1.75} className="ab-banner__icon" aria-hidden />
          <span className="ab-banner__text">{t('Microphone is off in System Settings. Recording the call only.')}</span>
          {onOpenUrl ? (
            <button
              type="button"
              className="ab-banner__action"
              onClick={() => onOpenUrl('x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone')}
            >
              {t('Open Settings')}
            </button>
          ) : null}
          <button type="button" className="kit-button kit-button--ghost kit-button--icon-xs" aria-label={t('Dismiss')} onClick={() => setMicDenied(false)}>
            <X size={13} strokeWidth={1.75} aria-hidden />
          </button>
        </div>
      ) : memoryBanner && !memoryUndone ? (
        <div className="ab-banner" role="status">
          <span className="ab-banner__text">{t('Saved to {1} memory', memoryBanner.spaceName)}</span>
          {memoryBanner.historyId ? (
            <button type="button" className="ab-banner__action" onClick={() => void handleUndoMemory()}>
              {t('Undo')}
            </button>
          ) : null}
          <button type="button" className="kit-button kit-button--ghost kit-button--icon-xs" aria-label={t('Dismiss')} onClick={() => setMemoryBanner(null)}>
            <X size={13} strokeWidth={1.75} aria-hidden />
          </button>
        </div>
      ) : stopNotice && !dismissedStopNotice ? (
        <div className="ab-banner" role="status">
          <span className="ab-banner__text">
            {stopNotice === 'tab-closed' ? t('Tab closed — recording stopped.') : t('Page navigated away — recording stopped.')}
          </span>
          <button type="button" className="kit-button kit-button--ghost kit-button--icon-xs" aria-label={t('Dismiss')} onClick={() => setDismissedStopNotice(true)}>
            <X size={13} strokeWidth={1.75} aria-hidden />
          </button>
        </div>
      ) : noAudioNotice && isRecording ? (
        <div className="ab-banner" role="status">
          <span className="ab-banner__text">{t('No audio detected on this tab yet.')}</span>
        </div>
      ) : null}

      {/* Scrollable Main Content */}
      <div
        ref={bodyRef}
        className="ab-body"
        onScroll={() => {
          const el = bodyRef.current;
          if (!el) return;
          const away = el.scrollHeight - el.scrollTop - el.clientHeight > 48;
          setIsScrolledUp(away);
        }}
      >
        {tab === 'transcript' ? (
          <div className="ab-transcript" role="tabpanel">
            {speakerGroups.length === 0 && detail.partials.length === 0 ? (
              <div className="ab-transcript-empty">
                <AudioLines size={24} strokeWidth={1.5} aria-hidden />
                <strong>{isPaused ? t('Recording paused') : isLive ? t('Listening on this Mac') : t('No speech transcribed')}</strong>
                <p>{isLive ? (detail.micEnabled ? t('Speech from this tab and your microphone will appear here.') : t('Only this tab is being transcribed. Turn on the microphone to include your voice.')) : t('Your notes and bookmarks are still available.')}</p>
                <button type="button" className="kit-button kit-button--secondary kit-button--sm" onClick={() => setTab('notes')}>{notes.value ? t('View notes') : t('Add a note')}</button>
              </div>
            ) : (
              speakerGroups.map(group => (
                <div key={group.key} className="ab-speaker-group">
                  {editingSpeaker === group.source ? (
                    <input
                      type="text"
                      className="ab-speaker-edit"
                      value={speakerDraft}
                      autoFocus
                      aria-label={t('Speaker name')}
                      onChange={event => setSpeakerDraft(event.target.value)}
                      onBlur={() => void handleCommitSpeakerRename(group.source)}
                      onKeyDown={event => {
                        if (event.key === 'Enter') void handleCommitSpeakerRename(group.source);
                        if (event.key === 'Escape') setEditingSpeaker(null);
                      }}
                    />
                  ) : (
                    <button
                      type="button"
                      className="ab-speaker-btn"
                      title={t('Rename speaker')}
                      onClick={() => {
                        setSpeakerDraft(group.speaker);
                        setEditingSpeaker(group.source);
                      }}
                    >
                      {group.speaker}
                    </button>
                  )}

                  {group.segments.map(seg => {
                    const isStarred = bookmarkedSegmentIds.has(seg.id);
                    const isHighlighted = highlightedSegmentId === seg.id;
                    return (
                      <div key={seg.id} data-seg-id={seg.id} className="ab-line" data-highlighted={isHighlighted} data-starred-row={isStarred}>
                        <button
                          type="button"
                          className="ab-stamp"
                          title={seg.mediaTimeSec !== null ? t('Jump video to timestamp') : t('Jump to moment')}
                          onClick={() => void jumpToSegment(seg, true)}
                        >
                          <bdi dir="ltr">{formatTimestamp(seg.mediaTimeSec, seg.elapsedMs)}</bdi>
                        </button>
                        <p className="ab-line__text">{highlightQuery(seg.text, searchQuery)}</p>
                        <span className="ab-star-wrap" data-starred={isStarred}>
                          <button
                            type="button"
                            className="ab-star-btn"
                            data-starred={isStarred}
                            aria-pressed={isStarred}
                            aria-label={isStarred ? t('Remove key moment') : t('Mark key moment')}
                            title={isStarred ? t('Remove key moment') : t('Mark key moment')}
                            onClick={() => void handleToggleStar(seg)}
                          >
                            <Star size={13} fill={isStarred ? 'currentColor' : 'none'} strokeWidth={1.75} aria-hidden />
                          </button>
                        </span>
                      </div>
                    );
                  })}
                </div>
              ))
            )}

            {detail.partials.map(partial => (
              <div key={`${partial.source}-partial`} className="ab-line ab-line--partial" aria-live="polite">
                <span className="ab-stamp">
                  <bdi dir="ltr">{formatTimestamp(partial.mediaTimeSec, partial.elapsedMs)}</bdi>
                </span>
                <p className="ab-line__text">{partial.text}</p>
                <span aria-hidden />
              </div>
            ))}

            {isLive && isScrolledUp ? (
              <button
                type="button"
                className="ab-jump-live"
                onClick={() => {
                  setIsScrolledUp(false);
                  setHighlightedSegmentId(null);
                  const el = bodyRef.current;
                  if (el) el.scrollTo({top: el.scrollHeight, behavior: 'smooth'});
                }}
              >
                {t('Jump to live')}
              </button>
            ) : null}
          </div>
        ) : null}

        {tab === 'notes' ? (
          <div className="ab-notes" role="tabpanel">
            <div className="ab-notes__head">
              <h3 className="ab-section-title">{t('Notes')}</h3>
              <span className="ab-notes__saved" role="status">
                {notes.status === 'failed' ? (
                  <button type="button" className="ab-link-btn" onClick={() => void notes.flush()}>{t('Save failed. Retry')}</button>
                ) : notes.status === 'saving' ? t('Saving…') : notes.status === 'saved' ? (
                  <><Check size={13} strokeWidth={1.9} aria-hidden />{t('Saved')}</>
                ) : null}
              </span>
              <button type="button" className="ab-mark" aria-label={t('Mark moment')} title={t('Mark moment')}
                onClick={() => void handleMarkMoment()}>
                <Bookmark size={13} strokeWidth={1.8} aria-hidden />
                <span>{t('Mark moment')}</span>
              </button>
            </div>
            <textarea
              ref={notesRef}
              className="ab-notes__editor"
              value={notes.value}
              placeholder={t('Jot down decisions, quotes, or follow-ups. Blended with the transcript when summarizing.')}
              aria-label={t('Meeting notes')}
              onChange={event => notes.change(event.target.value)}
              onBlur={() => void notes.flush()}
            />

            <div className="ab-moments">
              {detail.bookmarks.length > 0 ? <h3 className="ab-section-title">{t('Key moments')}</h3> : null}
              {detail.bookmarks.length === 0 ? (
                momentsTipDismissed ? null : (
                  <div style={{display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8}}>
                    <p className="ab-idle__desc" style={{textAlign: 'start', maxWidth: 'none', margin: 0}}>
                      {t('Star any transcript line or press ⌃⇧M during a call.')}
                    </p>
                    <button
                      type="button"
                      className="kit-button kit-button--ghost kit-button--icon-xs"
                      aria-label={t('Dismiss')}
                      title={t('Dismiss')}
                      onClick={() => {
                        setMomentsTipDismissed(true);
                        try {
                          localStorage.setItem('aux:ab:moments-tip-dismissed', '1');
                        } catch {
                          // ignore storage restrictions
                        }
                      }}
                    >
                      <X size={13} strokeWidth={1.75} aria-hidden />
                    </button>
                  </div>
                )
              ) : (
                detail.bookmarks.map(bm => (
                  <div key={bm.id} className="ab-moment-row">
                    <button
                      type="button"
                      className="ab-stamp"
                      onClick={() => void jumpToSegment({id: bm.segmentId ?? '', mediaTimeSec: bm.mediaTimeSec, elapsedMs: bm.elapsedMs}, true)}
                    >
                      <bdi dir="ltr">{formatTimestamp(bm.mediaTimeSec, bm.elapsedMs)}</bdi>
                    </button>
                    <span className="ab-moment-row__text">{bm.label || bm.excerpt}</span>
                    <button
                      type="button"
                      className="kit-button kit-button--ghost kit-button--icon-xs"
                      aria-label={t('Remove key moment')}
                      onClick={() => void client.removeBookmark(detail.id, bm.id).then(() => onDetailUpdated?.({
                        ...detail,
                        bookmarks: detail.bookmarks.filter(item => item.id !== bm.id),
                        bookmarkCount: Math.max(0, detail.bookmarkCount - 1),
                      }))}
                    >
                      <Trash2 size={13} strokeWidth={1.75} aria-hidden />
                    </button>
                  </div>
                ))
              )}
            </div>
          </div>
        ) : null}

        {tab === 'summary' ? (
          <div className="ab-summary" role="tabpanel">
            {isDistilling ? (
              <>
                <section>
                  <h3 className="ab-section-title">{t('Overview')}</h3>
                  <div className="ab-skeleton-line" />
                  <div className="ab-skeleton-line ab-skeleton-line--mid" />
                </section>
                <section>
                  <h3 className="ab-section-title">{t('Decisions')}</h3>
                  <div className="ab-skeleton-line ab-skeleton-line--mid" />
                  <div className="ab-skeleton-line ab-skeleton-line--short" />
                </section>
                <section>
                  <h3 className="ab-section-title">{t('Action items')}</h3>
                  <div className="ab-skeleton-line" />
                  <div className="ab-skeleton-line ab-skeleton-line--short" />
                </section>
              </>
            ) : detail.summary ? (
              <>
                {usedExtractive ? (
                  <div className="ab-banner" style={{marginInline: 0}}>
                    <span className="ab-banner__text">
                      {t('Local outline ready. Connect a model for AI summaries.')}
                    </span>
                    {onOpenSettings ? (
                      <button type="button" className="ab-banner__action" onClick={() => onOpenSettings('model')}>
                        {t('Models')}
                      </button>
                    ) : null}
                  </div>
                ) : null}

                {detail.summary.overview ? (
                  <section>
                    <h3 className="ab-section-title">{t('Overview')}</h3>
                    <p className="ab-overview">{detail.summary.overview}</p>
                  </section>
                ) : null}

                {detail.summary.decisions.length > 0 ? (
                  <section>
                    <h3 className="ab-section-title">{t('Decisions')}</h3>
                    <ul className="ab-list">
                      {detail.summary.decisions.map((item, idx) => (
                        <li key={idx} className="ab-list__item">
                          <span className="ab-list__bullet" aria-hidden />
                          <span className="ab-list__content">{item}</span>
                        </li>
                      ))}
                    </ul>
                  </section>
                ) : null}

                {detail.summary.actionItems.length > 0 ? (
                  <section>
                    <h3 className="ab-section-title">{t('Action items')}</h3>
                    <ul className="ab-list">
                      {detail.summary.actionItems.map((item: AudioBrainActionItem, idx) => {
                        const meta = [item.owner, item.due].filter(Boolean).join(' · ');
                        return (
                          <li key={idx} className="ab-list__item">
                            <span className="ab-list__bullet" aria-hidden />
                            <span className="ab-list__content">
                              {item.text}
                              {meta ? <span className="ab-owner">{meta}</span> : null}
                            </span>
                            {hasLinear && onLaunchChat ? (
                              <span className="ab-item-action-wrap">
                                <button
                                  type="button"
                                  className="ab-item-action"
                                  onClick={() => onLaunchChat(buildLinearIssuesPrompt(detail, item), detail.spaceId)}
                                >
                                  {t('Create issue')}
                                </button>
                              </span>
                            ) : null}
                          </li>
                        );
                      })}
                    </ul>
                  </section>
                ) : null}

                {detail.summary.openQuestions.length > 0 ? (
                  <section>
                    <h3 className="ab-section-title">{t('Open questions')}</h3>
                    <ul className="ab-list">
                      {detail.summary.openQuestions.map((q, idx) => (
                        <li key={idx} className="ab-list__item">
                          <span className="ab-list__bullet" aria-hidden />
                          <span className="ab-list__content">{q}</span>
                        </li>
                      ))}
                    </ul>
                  </section>
                ) : null}

                {detail.summary.keyMoments.length > 0 ? (
                  <section>
                    <h3 className="ab-section-title">{t('Key moments')}</h3>
                    <div className="ab-moments">
                      {detail.summary.keyMoments.map((km, idx) => (
                        <div key={idx} className="ab-moment-row">
                          <button
                            type="button"
                            className="ab-stamp"
                            onClick={() => void jumpToSegment({id: km.segmentId ?? '', mediaTimeSec: km.mediaTimeSec ?? null, elapsedMs: km.elapsedMs}, true)}
                          >
                            <bdi dir="ltr">{formatTimestamp(km.mediaTimeSec, km.elapsedMs)}</bdi>
                          </button>
                          <span className="ab-moment-row__text">{km.label}</span>
                        </div>
                      ))}
                    </div>
                  </section>
                ) : null}

                {/* Two same-height 28px action buttons; Linear button gated on configured Linear connector (#62 #8) */}
                {onLaunchChat ? (
                  <div className="ab-summary-actions">
                    <button
                      type="button"
                      className="kit-button kit-button--default kit-button--sm kit-button--pill"
                      onClick={() => onLaunchChat(buildFollowUpPrompt(detail), detail.spaceId)}
                    >
                      {t('Draft follow-up')}
                    </button>
                    {hasLinear ? (
                      <button
                        type="button"
                        className="kit-button kit-button--outline kit-button--sm kit-button--pill"
                        onClick={() => onLaunchChat(buildLinearIssuesPrompt(detail), detail.spaceId)}
                      >
                        {actionCount > 0 ? t('Create Linear issues ({1})', actionCount) : t('Create Linear issues')}
                      </button>
                    ) : null}
                  </div>
                ) : null}

                {/* Tags & Space Memory footer (+ tag expands on click; no duplicate saved text when banner visible) */}
                <div className="ab-tag-pills">
                  {detail.tags.map(tag => (
                    <span key={tag} className="ab-tag-pill">
                      #{tag}
                      <button type="button" aria-label={t('Remove tag')} onClick={() => void handleRemoveTag(tag)}>
                        <X size={11} strokeWidth={2} aria-hidden />
                      </button>
                    </span>
                  ))}
                  {addingTag ? (
                    <input
                      type="text"
                      className="ab-tag-input"
                      value={newTagDraft}
                      autoFocus
                      placeholder={t('Tag')}
                      aria-label={t('Add tag')}
                      onChange={event => setNewTagDraft(event.target.value)}
                      onBlur={() => void handleAddTag()}
                      onKeyDown={event => {
                        if (event.key === 'Enter') {
                          event.preventDefault();
                          void handleAddTag();
                        }
                        if (event.key === 'Escape') {
                          setNewTagDraft('');
                          setAddingTag(false);
                        }
                      }}
                    />
                  ) : (
                    <button type="button" className="ab-tag-add" onClick={() => setAddingTag(true)}>
                      {t('+ tag')}
                    </button>
                  )}
                </div>

                <div className="ab-memory-row">
                  {detail.memorySavedPath && !memoryUndone ? (
                    <>
                      <span>{memoryBanner ? '' : t('Saved to {1} memory', detail.spaceName || t('this Space'))}</span>
                      {onOpenSettings ? (
                        <button type="button" className="ab-link-btn" onClick={() => onOpenSettings('memories/files')}>
                          {t('Open memory')}
                        </button>
                      ) : null}
                    </>
                  ) : (
                    <>
                      <span>{t('Not saved to Space memory')}</span>
                      {!isLive ? (
                        <button type="button" className="ab-link-btn" onClick={() => void client.distill(detail.id, true).then(res => onDetailUpdated?.({...detail, ...res.session, summary: res.summary}))}>
                          {t('Save to memory')}
                        </button>
                      ) : null}
                    </>
                  )}
                </div>
              </>
            ) : (
              <div className="ab-empty-inline">
                {isLive
                  ? t('Summary distills automatically when you stop recording.')
                  : (
                    <Fragment>
                      <p style={{margin: '0 0 10px'}}>{t('No summary yet.')}</p>
                      {detail.segments.length > 0 ? (
                        <button type="button" className="kit-button kit-button--outline kit-button--sm kit-button--pill" onClick={() => void handleRedistill()}>
                          {t('Generate summary')}
                        </button>
                      ) : null}
                    </Fragment>
                  )}
              </div>
            )}
          </div>
        ) : null}
      </div>

      <div className="ab-composer">
        {inlineAsk ? (
          <section className="ab-answer" aria-label={t('Ask Aux reply')}>
            <div className="ab-answer__head">
              <h3 title={inlineAsk.question}>{inlineAsk.question}</h3>
              <div className="ab-answer__actions">
                {inlineAsk.answer && !inlineAsk.isStreaming ? <CopyButton value={inlineAsk.answer} /> : null}
                {inlineAsk.chatSessionId && onOpenChatSession ? (
                  <button type="button" className="kit-button kit-button--ghost kit-button--icon-xs"
                    aria-label={t('Open in Chat')} title={t('Open in Chat')}
                    onClick={() => onOpenChatSession(inlineAsk.chatSessionId!)}>
                    <ArrowUpRight size={15} strokeWidth={1.75} aria-hidden />
                  </button>
                ) : null}
                {onDismissInlineAsk ? (
                  <button type="button" className="kit-button kit-button--ghost kit-button--icon-xs"
                    aria-label={t('Dismiss')} title={t('Dismiss')} onClick={onDismissInlineAsk}>
                    <X size={14} strokeWidth={1.75} aria-hidden />
                  </button>
                ) : null}
              </div>
            </div>
            <div className="ab-answer__body" key={inlineAsk.question} aria-busy={inlineAsk.isStreaming}>
              {inlineAsk.error ? (
                <div role="alert">{inlineAsk.error}</div>
              ) : inlineAsk.answer ? (
                <Markdown text={inlineAsk.answer} isStreaming={inlineAsk.isStreaming} />
              ) : (
                <div className="ab-answer__status" role="status" aria-label={t('Aux · thinking…')}>{inlineAsk.statusText || t('Checking transcript and Space memory…')}</div>
              )}
              {inlineAsk.needsAttention && inlineAsk.chatSessionId && onOpenChatSession ? (
                <button type="button" className="ab-link-btn" onClick={() => onOpenChatSession(inlineAsk.chatSessionId!)}>
                  {t('Action needs your input — Open in Chat')}
                </button>
              ) : null}
            </div>
          </section>
        ) : null}

        <div className="ab-composer__row">
          <textarea
            ref={askInputRef}
            rows={1}
            className="ab-composer__input"
            value={askText}
            placeholder={t('Ask Aux about this call…')}
            aria-label={t('Ask Aux about this recording')}
            onChange={event => setAskText(event.target.value)}
            onKeyDown={event => {
              if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
                event.preventDefault();
                handleAskSubmit();
              }
            }}
          />
          <button
            type="button"
            className="ab-send"
            disabled={!askText.trim()}
            aria-label={t('Ask Aux')}
            title={t('Ask Aux (⌃⇧A)')}
            onClick={handleAskSubmit}
          >
            <ArrowUp size={15} strokeWidth={2} aria-hidden />
          </button>
        </div>
      </div>
    </div>
  );
}
