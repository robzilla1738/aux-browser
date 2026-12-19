// New Tab's sections (sections.ts): Chats under Home, recent chats by day with filters and a search, as the Chats page reads
// them; New chat over it, the app's new chat live in this page; the hints that they are there, and the swipe, click, keys
// and Back and Forward that move between them.
import {ChevronDown, ChevronUp, Folder, Search} from 'lucide-react';
import {useEffect, useRef, useState, type ComponentType} from 'react';
import {byDay, listRequest, previewOf, SEARCH_WAIT_MS, statusMark, titleOf, type ChatItem} from '../../app/chat-row.ts';
import {auxAddress} from '../../platform/pages.ts';
import {split, type Project} from '../../settings/pages/projects.ts';
import {Skeleton} from '../../settings/kit/Kit.tsx';
import {t} from '../../strings/t.ts';
import {isNewChatEntry, NEW_CHAT_ENTRY, swipeTarget, type Section} from '../sections.ts';
import {createSectionMotion, type SectionMotion} from '../section-motion.ts';
import {scrollsFirst} from '../scrolls-first.ts';
import type {Around} from './Around.tsx';
import {ChatSkeleton} from '../../app/ChatSkeleton.tsx';
import {useChatTabIcon} from '../../app/chat-tab-icon.ts';
import type {Chat} from '../../chat/session/store.ts';
import type {NewChatProps} from '../new-chat.tsx';

/** What the section lists at a time. */
const SHOWN = 60;
type Filter = 'all' | 'running' | 'suspended' | 'archived';
const FILTERS: {id: Filter; label: string}[] = [{id: 'all', label: t('All')}, {id: 'running', label: t('Running')}, {id: 'suspended', label: t('Needs you')}, {id: 'archived', label: t('Archived')}];
/** The daemon's request for a filter: a status it filters itself, or the archived chats instead of the others. */
export const chatsRequest = (accountId: number, search: string, filter: Filter) =>
  ({...listRequest(accountId, search, filter === 'running' || filter === 'suspended' ? {status: filter} : {}), ...(filter === 'archived' ? {archived: 'only'} : {}), limit: SHOWN});

const time = new Intl.DateTimeFormat(undefined, {timeStyle: 'short'});
const weekday = new Intl.DateTimeFormat(undefined, {weekday: 'short'});
const date = new Intl.DateTimeFormat(undefined, {month: 'short', day: 'numeric'});
/** When a chat last changed: the time today, the day this week, else the date. */
export function whenOf(updatedAt: string, now: number): string {
  const at = new Date(updatedAt), days = (new Date(now).setHours(0, 0, 0, 0) - new Date(updatedAt).setHours(0, 0, 0, 0)) / 86_400_000;
  return days < 1 ? time.format(at) : days < 7 ? weekday.format(at) : date.format(at);
}

type Navigation = {entries(): {sameDocument: boolean}[]; currentEntry: {index: number} | null};
/** Leaves New chat's history entry for Home's: back to it where it is this page's, else the entry becomes Home's. */
function leaveNewChatEntry() {
  const navigation = (globalThis as {navigation?: Navigation}).navigation;
  const index = navigation?.currentEntry?.index ?? 0;
  if (index > 0 && navigation?.entries()[index - 1]?.sameDocument) history.back();
  else history.replaceState(null, '');
}

/** The sections' place, written to the page as `--aux-nt-reveal` (-1 New chat, 0 Home, 1 Chats) each frame, the section
 * aimed for, and the one the page last came to rest at. New chat has its own history entry (sections.ts): going there adds
 * it, leaving goes back to Home's, and Back and Forward move the page as a swipe does. `onIntent` is told when New chat is
 * about to be wanted (a swipe toward it begun), and `onArrive` when the page comes to rest at a section. */
export function useSections(onArrive: (section: Section) => void, onIntent: () => void): {section: Section; arrived: Section; go(to: Section): void} {
  // A page opened on New chat's entry starts there (public/aux/newtab-theme.js drew its first frame so).
  const [start] = useState<Section>(() => (isNewChatEntry(history.state) ? -1 : 0));
  const [section, setSection] = useState<Section>(start);
  const [arrived, setArrived] = useState<Section>(start);
  const sections = useRef<SectionMotion>(undefined);
  const told = useRef({onArrive, onIntent});
  told.current = {onArrive, onIntent};
  useEffect(() => {
    const root = document.documentElement;
    let aim = start;
    /** Set while Back or Forward moves the page, which is already on the entry it goes to. */
    let isFollowingHistory = false;
    if (start === -1) told.current.onIntent();
    const motion = (sections.current = createSectionMotion({
      scrolls: event => scrollsFirst(event.target, event.deltaY),
      target: (from, event) => {
        const to = swipeTarget(from, event);
        if (to === -1) told.current.onIntent();
        return to;
      },
      draw: ({position}, toward) => {
        root.style.setProperty('--aux-nt-reveal', String(position));
        root.toggleAttribute('data-nt-chats', position > 0 || toward === 1);
        root.toggleAttribute('data-nt-new', position < 0 || toward === -1);
      },
      aimed: to => {
        if (to !== 0) {
          document.querySelectorAll<HTMLElement>('.widget-manage :popover-open, .widget-layout:popover-open')
            .forEach(menu => menu.hidePopover());
        }
        if (!isFollowingHistory && (to === -1) !== isNewChatEntry(history.state)) {
          if (to === -1) history.pushState(NEW_CHAT_ENTRY, '');
          else leaveNewChatEntry();
        }
        setSection((aim = to));
      },
      arrive: to => (setArrived(to), told.current.onArrive(to)),
    }, start));
    const follow = () => {
      const to: Section = isNewChatEntry(history.state) ? -1 : 0;
      // Chats has no entry: Back there leaves New Tab, and a step that lands on Home's entry leaves the page where it is.
      if (to === aim || (to === 0 && aim === 1)) return;
      if (to === -1) told.current.onIntent();
      isFollowingHistory = true;
      motion.go(to, 0);
      isFollowingHistory = false;
    };
    window.addEventListener('popstate', follow);
    return () => {
      window.removeEventListener('popstate', follow);
      motion.stop();
    };
  }, []);
  // The sections away are out of reach: Home's parts while another shows.
  useEffect(() => void document.querySelector('.nt-content')?.toggleAttribute('inert', section !== 0), [section]);
  // The tab is New chat's while it shows, as a new chat's page is (app/ChatPage.tsx): its title and its chat mark.
  const isNewChat = section === -1;
  useEffect(() => {
    if (!isNewChat) return;
    const title = document.title;
    document.title = t('New chat');
    return () => void (document.title = title);
  }, [isNewChat]);
  useChatTabIcon(isNewChat);
  return {section, arrived, go: to => sections.current?.go(to, 0)};
}

/** Home's head: the hint that New chat is over it, which also goes there; pointing at it or reaching it by the keyboard
 * fetches New chat ahead (`onIntent`). */
export function NewChatHint({onOpen, onIntent}: {onOpen(): void; onIntent(): void}) {
  return (
    <button type="button" className="nt-sections-hint" onPointerEnter={onIntent} onFocus={onIntent} onPointerDown={onIntent} onClick={onOpen}>
      <span>{t('New chat')}</span>
      <ChevronDown size={16} strokeWidth={1.75} aria-hidden />
    </button>
  );
}

/** New chat, over Home: the app's new chat, live in this page (new-chat.tsx), once it is fetched; the skeleton of a new
 * chat's page while it is on its way, wanted but not yet here; nothing before it is wanted. */
export function NewChat({isOpen, isShown, content: Content, isWanted, onChat}: {isOpen: boolean; isShown: boolean; content: ComponentType<NewChatProps> | undefined; isWanted: boolean; onChat(chat: Chat): void}) {
  return (
    <section className="nt-new" aria-label={t('New chat')} inert={!isOpen}>
      {Content ? <Content isShown={isShown} onChat={onChat} /> : isWanted ? <ChatSkeleton isNew /> : null}
    </section>
  );
}

/** Home's foot: the hint that Chats is under it, which also opens it. */
export function ChatsHint({onOpen}: {onOpen(): void}) {
  return (
    <button type="button" className="nt-sections-hint" onClick={onOpen}>
      <ChevronUp size={16} strokeWidth={1.75} aria-hidden />
      <span>{t('Chats')}</span>
    </button>
  );
}

/** The Chats section: recent chats under day headings, the filters and a search; a chat opens in this tab. `hasHint`: the
 * chevron at its head that goes back Home (Escape, a swipe and a scroll go back either way). */
export function Chats({around, isOpen, hasHint, onClose, onShow}: {around: Around; isOpen: boolean; hasHint: boolean; onClose(): void; onShow(accountId: number, chatId: string): void}) {
  const [filter, setFilter] = useState<Filter>('all');
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set());
  const [folders, setFolders] = useState<{accountId: number; projects: Project[]}>();
  useEffect(() => {
    if (!isOpen) return;
    let active = true;
    void around.loadDaemon().then(async daemon => {
      const {accountId} = await daemon.binding();
      const projects = await daemon.query('projects.list', {accountId});
      if (active && Array.isArray(projects)) setFolders({accountId, projects: split(projects).active});
    }).catch(() => { if (active) setFolders(undefined); });
    return () => { active = false; };
  }, [isOpen, around.loadDaemon]);
  const [typed, setTyped] = useState('');
  const [search, setSearch] = useState('');
  const [read, setRead] = useState<{accountId: number; chats: ChatItem[]} | 'failed'>();
  const [asked, setAsked] = useState(0);
  const field = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (typed === search) return;
    const timer = setTimeout(() => { setSearch(typed); setCollapsed(new Set()); }, SEARCH_WAIT_MS);
    return () => clearTimeout(timer);
  }, [typed, search]);
  // Read each time the section opens, and as the search or filter changes while it shows.
  useEffect(() => {
    if (!isOpen) return;
    let isCurrent = true;
    void around.loadDaemon().then(async daemon => {
      const {accountId} = await daemon.binding();
      const chats = (await daemon.query('sessions.listPreviewItems', chatsRequest(accountId, search, filter))) as ChatItem[];
      if (isCurrent) setRead({accountId, chats: Array.isArray(chats) ? chats : []});
    }).catch(() => (isCurrent ? setRead(current => (current && current !== 'failed' ? current : 'failed')) : undefined));
    return () => void (isCurrent = false);
  }, [isOpen, search, filter, asked]);
  useEffect(() => {
    if (!isOpen) return;
    field.current?.focus({preventScroll: true});
    // Escape in a search with words clears them first, as a search field does; then it goes back to Home.
    const escape = (event: KeyboardEvent) => (event.key === 'Escape' && !event.defaultPrevented && !(event.target === field.current && field.current?.value) ? onClose() : undefined);
    window.addEventListener('keydown', escape);
    return () => window.removeEventListener('keydown', escape);
  }, [isOpen]);
  const now = around.now();
  const list = read && read !== 'failed' ? read.chats : undefined;
  return (
    <section className="nt-chats" aria-label={t('Chats')} inert={!isOpen}>
      {hasHint ? (
        <button type="button" className="nt-sections-hint nt-sections-hint--back" aria-label={t('New Tab')} onClick={onClose}>
          <ChevronDown size={16} strokeWidth={1.75} aria-hidden />
        </button>
      ) : null}
      <div className="nt-chats__column">
        <div className="nt-chats__tools">
          <label className="nt-chats__search">
            <Search size={16} strokeWidth={1.75} aria-hidden />
            <input ref={field} type="search" placeholder={t('Search chats')} aria-label={t('Search chats')} value={typed} onChange={event => setTyped(event.target.value)} />
          </label>
          <div className="nt-chats__filters" role="group" aria-label={t('Filter')}>
            {FILTERS.map(each => (
              <button key={each.id} type="button" className="nt-chip" aria-pressed={filter === each.id} onClick={() => { setFilter(each.id); setCollapsed(new Set()); }}>{each.label}</button>
            ))}
          </div>
        </div>
        {folders && read && read !== 'failed' && read.accountId === folders.accountId && folders.projects.length > 0 && (
          <nav className="nt-chats__projects" aria-label={t('Projects')}>
            {folders.projects.map(project => (
              <a key={project.id} className="nt-chip" title={project.name} href={auxAddress(`/u/${folders.accountId}/projects/${encodeURIComponent(project.id)}`)}>
                <Folder size={15} strokeWidth={1.75} aria-hidden /><span>{project.name}</span>
              </a>
            ))}
          </nav>
        )}
        {read === 'failed' ? (
          <p className="nt-chats__empty" role="alert">{t('Could not load chats.')} <button type="button" onClick={() => setAsked(count => count + 1)}>{t('Try again')}</button></p>
        ) : !list ? (
          // A day and its rows as the list draws them (a title, its last line, when), with bars where their words come.
          <section className="nt-chats__day nt-chats__loading" role="status" aria-label={t('Loading…')}>
            <h2><Skeleton width={44} height={10} /></h2>
            <ul>
              {[[46, 62], [38, 44], [54, 70], [32, 50], [42, 58]].map(([title, preview], row) => (
                <li key={row}>
                  <span className="nt-chats__row">
                    <span className="nt-chats__title"><Skeleton width={`${title}%`} height={13} /></span>
                    <span className="nt-chats__preview"><Skeleton width={`${preview}%`} height={10} /></span>
                    <span className="nt-chats__when"><Skeleton width={36} height={10} /></span>
                  </span>
                </li>
              ))}
            </ul>
          </section>
        ) : !list.length ? (
          <p className="nt-chats__empty">{search.trim() || filter !== 'all' ? t('No matching chats') : t('No chats yet')}</p>
        ) : (
          byDay(list, now).map(group => (
            <section key={group.heading} className="nt-chats__day" aria-label={group.heading}>
              <h2><button type="button" aria-expanded={!collapsed.has(group.heading)} onClick={() => setCollapsed(previous => {
                const next = new Set(previous);
                if (!next.delete(group.heading)) next.add(group.heading);
                return next;
              })}>
                {group.heading}<ChevronDown size={14} aria-hidden />
              </button></h2>
              <div className="nt-chats__items" inert={collapsed.has(group.heading)}><ul>
                {group.chats.map(chat => {
                  const mark = statusMark(chat);
                  return (
                    <li key={chat.id}>
                      <button type="button" className="nt-chats__row" data-status={chat.status} onClick={() => onShow((read as {accountId: number}).accountId, chat.id)}>
                        <span className="nt-chats__title">{titleOf(chat)}</span>
                        <span className="nt-chats__preview">{previewOf(chat)}</span>
                        <span className="nt-chats__when">{mark && mark.kind !== 'unread' ? mark.text : whenOf(chat.updatedAt, now)}</span>
                      </button>
                    </li>
                  );
                })}
              </ul></div>
            </section>
          ))
        )}
      </div>
    </section>
  );
}
