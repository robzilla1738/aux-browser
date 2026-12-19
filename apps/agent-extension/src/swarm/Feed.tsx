import {ArrowDown, ArrowUp, AtSign, Hash, MessageSquare, Search} from 'lucide-react';
import {useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent} from 'react';
import {ago} from '../app/chat-row.ts';
import {EmptyState, Select} from '../settings/kit/Kit.tsx';
import {messageOf} from '../settings/toasts.ts';
import {t} from '../strings/t.ts';
import {feedOf, filtered, insertMention, memberMatcher, mentionAt, previewOf, type FeedItem} from './model.ts';
import {Avatar, PostText, RoleBadge, Runs, type TextActions} from './parts.tsx';
import type {SwarmDetail, SwarmMember, SwarmMessage} from './types.ts';

/** How near the end the page counts as at the end, so a new post scrolls into view. */
const AT_END_PX = 96;
const ALL = '';

/** What the feed scrolls: the board's own box when it stands in the side panel, else the page. */
const boxOf = (node: Element | null): HTMLElement => node?.closest<HTMLElement>('[data-swarm-scroller]') ?? document.documentElement;
const isAtEnd = (box: HTMLElement) => box.scrollTop + box.clientHeight >= box.scrollHeight - AT_END_PX;
const reducesMotion = () => matchMedia('(prefers-reduced-motion: reduce)').matches;
export const postId = (seq: number) => `swarm-post-${seq}`;
const NEEDS_YOU = /\[needs-you\]/i;

export type FeedProps = {
  detail: SwarmDetail;
  messages: readonly SwarmMessage[];
  hasEarlier: boolean;
  /** Where the person had read to when the board opened: the unread line stays there while the page is open. */
  seenAtOpen: number | undefined;
  /** A post to bring into view, by its `#seq`; `nonce` lets the same post be asked for twice. */
  focus: {seq: number; nonce: number} | undefined;
  /** The focused post is in view: the request is spent. */
  onFocused(): void;
  now: number;
  onEarlier(): Promise<void>;
  onSeen(seq: number): void;
  onRef(seq: number): void;
  onMember(name: string): void;
  /** Opens a member's chat: where the person answers what a `[needs-you]` notice says that member waits on. */
  onOpenChat(sessionId: string): void;
  /** The member whose posts and mentions the feed keeps, or '' for everyone: the Graph and an `@name` set it. */
  member: string;
  onMemberFilter(name: string): void;
  /** Posts the person's words to the board, in `channel` or else main; absent where the board takes no posts (archived). */
  onPost?(text: string, channel: string | undefined): Promise<void>;
};

export function Feed({detail, messages, hasEarlier, seenAtOpen, focus, onFocused, now, onEarlier, onSeen, onRef, onMember, onOpenChat, member, onMemberFilter: setMember, onPost}: FeedProps) {
  const [channel, setChannel] = useState(ALL);
  const [query, setQuery] = useState('');
  const [isLoadingEarlier, setLoadingEarlier] = useState(false);
  const [isAway, setAway] = useState(false);
  const [missed, setMissed] = useState(0);
  const feed = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLOListElement>(null);
  const wasAtEnd = useRef(true);
  const members = detail.members;
  const byName = useMemo(() => new Map(members.map(each => [each.name, each])), [members]);
  const isMember = useMemo(() => memberMatcher(members), [members]);
  const channels = useMemo(() => {
    const names = new Set(['main', ...detail.channels.filter(each => !each.archived).map(each => each.name)]);
    for (const message of messages) names.add(message.channel || 'main');
    return [...names];
  }, [detail.channels, messages]);
  const isFiltered = channel !== ALL || member !== ALL || query.trim() !== '';
  const shown = useMemo(() => filtered(messages, {channel: channel || undefined, members: member ? new Set([member]) : new Set(), query}), [messages, channel, member, query]);
  const items = useMemo(() => feedOf(shown, isFiltered ? undefined : seenAtOpen), [shown, isFiltered, seenAtOpen]);
  const actions: TextActions = {isMember, onRef, onMember};
  const last = messages.at(-1)?.seq ?? 0;
  const box = () => boxOf(feed.current);
  const toEnd = () => box().scrollTo({top: box().scrollHeight, behavior: reducesMotion() ? 'auto' : 'smooth'});

  // The end follows new posts while the page is there; elsewhere a count of what came waits on Jump to latest.
  useEffect(() => {
    const scroller = box(), events: EventTarget = scroller === document.documentElement ? window : scroller;
    const watch = () => {
      wasAtEnd.current = isAtEnd(scroller);
      setAway(!wasAtEnd.current);
      if (wasAtEnd.current) setMissed(0);
    };
    watch();
    events.addEventListener('scroll', watch, {passive: true});
    addEventListener('resize', watch, {passive: true});
    return () => (events.removeEventListener('scroll', watch), removeEventListener('resize', watch));
  }, []);
  // New posts the filters keep follow the end or count toward the pill; ones they hide do neither.
  const shownLast = shown.at(-1)?.seq ?? 0;
  const previousShownLast = useRef(shownLast);
  const filters = useRef({channel, member, query});
  useLayoutEffect(() => {
    const before = filters.current;
    filters.current = {channel, member, query};
    if (before.channel !== channel || before.member !== member || before.query !== query) {
      previousShownLast.current = shownLast;
      wasAtEnd.current = isAtEnd(box());
      setAway(!wasAtEnd.current);
      return setMissed(0);
    }
    if (shownLast <= previousShownLast.current) return void (previousShownLast.current = shownLast);
    const added = shown.filter(message => message.seq > previousShownLast.current).length;
    previousShownLast.current = shownLast;
    if (wasAtEnd.current) toEnd();
    else setMissed(count => count + added);
  }, [shownLast, channel, member, query]);
  // The person has read what is on screen once the end is in view while the page is visible. Measured here, after the
  // opening scroll, not from the state of the first render, so opening the board does not mark it read.
  useEffect(() => {
    if (last && document.visibilityState === 'visible' && isAtEnd(box())) onSeen(last);
  }, [isAway, last]);
  // Opening: at the unread line when there is one, else at the end.
  const opened = useRef(false);
  useLayoutEffect(() => {
    if (opened.current || !messages.length) return;
    opened.current = true;
    const unread = list.current?.querySelector<HTMLElement>('.swarm-unread');
    if (unread) unread.scrollIntoView({block: 'center'});
    else box().scrollTo({top: box().scrollHeight});
  }, [messages.length]);
  // A `#12` pressed: the post comes into view and flashes; filters that hide it are cleared first. The board clears the
  // request once it is shown, so later posts and filters leave the page where the person put it.
  useEffect(() => {
    if (!focus) return;
    if (!shown.some(message => message.seq === focus.seq) && isFiltered) {
      setChannel(ALL), setMember(ALL), setQuery('');
      return;
    }
    const node = document.getElementById(postId(focus.seq));
    if (!node) return;
    const brief = node.querySelector('details');
    if (brief) brief.open = true;
    onFocused();
    node.scrollIntoView({block: 'center', behavior: reducesMotion() ? 'auto' : 'smooth'});
    node.removeAttribute('data-flash');
    void node.offsetWidth;
    node.setAttribute('data-flash', '');
    setTimeout(() => node.removeAttribute('data-flash'), 1600);
  }, [focus, shown]);
  // Earlier posts go above without moving what is on screen.
  const earlier = async () => {
    const scroller = box(), before = scroller.scrollHeight;
    setLoadingEarlier(true);
    try {
      await onEarlier();
    } finally {
      setLoadingEarlier(false);
    }
    requestAnimationFrame(() => scroller.scrollBy({top: scroller.scrollHeight - before}));
  };

  return (
    <div ref={feed} className="swarm-feed">
      <div className="swarm-feed__filters" role="toolbar" aria-label={t('Filter posts')}>
        <div className="app-chips swarm-feed__channels" role="radiogroup" aria-label={t('Channel')}>
          {[ALL, ...channels].map(each => (
            <button key={each || 'all'} type="button" role="radio" aria-checked={channel === each} onClick={() => setChannel(each)}>
              {each === ALL ? t('All') : <><Hash size={12} strokeWidth={2} aria-hidden />{each}</>}
            </button>
          ))}
        </div>
        <Select
          label={t('Member')}
          isSmall
          value={member}
          options={[{value: ALL, label: t('Everyone')}, ...members.map(each => ({value: each.name, label: each.name}))]}
          onChange={setMember}
        />
        <label className="swarm-feed__search">
          <Search size={14} strokeWidth={1.75} aria-hidden />
          <input type="search" className="kit-input" placeholder={t('Search posts')} aria-label={t('Search posts')} value={query} onChange={event => setQuery(event.target.value)}
            onKeyDown={event => event.key === 'Escape' && query ? (event.stopPropagation(), setQuery('')) : undefined} />
        </label>
      </div>
      {hasEarlier && !isFiltered ? (
        <button type="button" className="kit-button kit-button--ghost kit-button--sm swarm-feed__earlier" disabled={isLoadingEarlier} onClick={() => void earlier()}>
          {isLoadingEarlier ? <span className="kit-spinner" aria-hidden /> : null}
          {t('Load earlier')}
        </button>
      ) : null}
      {items.length ? (
        <ol ref={list} className="swarm-feed__list">
          {items.map(item => <FeedRow key={item.key} item={item} searching={Boolean(query.trim())} byName={byName} actions={actions} now={now} onOpenChat={onOpenChat} />)}
        </ol>
      ) : (
        <EmptyState
          icon={isFiltered ? <Search size={20} strokeWidth={1.75} aria-hidden /> : <MessageSquare size={20} strokeWidth={1.75} aria-hidden />}
          title={isFiltered ? t('No posts match') : t('No posts yet')}
          {...(isFiltered ? {} : {description: t('Posts from the coordinator and its team show here as they come.')})}
        >
          {isFiltered ? <button type="button" className="kit-button kit-button--outline kit-button--sm" onClick={() => (setChannel(ALL), setMember(ALL), setQuery(''))}>{t('Clear filters')}</button> : null}
        </EmptyState>
      )}
      <div className="swarm-feed__foot" data-composer={onPost ? '' : undefined}>
        {isAway && items.length ? (
          <div className="swarm-feed__dock">
            <button type="button" className="kit-button kit-button--secondary kit-button--sm kit-button--pill swarm-feed__latest" onClick={toEnd}>
              <ArrowDown size={14} strokeWidth={1.75} aria-hidden />
              {missed ? t('{1} new', missed) : t('Jump to latest')}
            </button>
          </div>
        ) : null}
        {onPost ? <BoardComposer members={members} channel={channel || undefined} onPost={onPost} /> : null}
      </div>
    </div>
  );
}

/** The board's composer: Return posts, Shift-Return starts a line, and `@` offers the members to name. A failed post keeps
 * its words and says why under them. */
function BoardComposer({members, channel, onPost}: {members: readonly SwarmMember[]; channel: string | undefined; onPost(text: string, channel: string | undefined): Promise<void>}) {
  const [text, setText] = useState('');
  const [caret, setCaret] = useState(0);
  const [isPosting, setPosting] = useState(false);
  const [failure, setFailure] = useState('');
  const [picked, setPicked] = useState(0);
  const [isPickerDismissed, setPickerDismissed] = useState(false);
  const field = useRef<HTMLTextAreaElement>(null);
  const typing = mentionAt(text, caret);
  const names = useMemo(() => ['all', ...members.filter(each => each.state !== 'killed').map(each => each.name)], [members]);
  const offered = typing && !isPickerDismissed ? names.filter(name => name.startsWith(typing.query)) : [];
  const chosen = offered[Math.min(picked, offered.length - 1)];
  const canPost = text.trim() !== '' && !isPosting;
  const edit = (next: string, at: number) => (setText(next), setCaret(at), setPicked(0), setPickerDismissed(false), setFailure(''));
  const mention = (name: string) => {
    const next = insertMention(text, caret, name);
    edit(next.text, next.caret);
    requestAnimationFrame(() => field.current?.setSelectionRange(next.caret, next.caret));
    field.current?.focus();
  };
  const startMention = () => {
    const before = text.slice(0, caret);
    const at = before && !/\s$/.test(before) ? ' @' : '@';
    const next = before + at + text.slice(caret);
    edit(next, caret + at.length);
    requestAnimationFrame(() => field.current?.setSelectionRange(caret + at.length, caret + at.length));
    field.current?.focus();
  };
  const post = async () => {
    if (!canPost) return;
    setPosting(true);
    setFailure('');
    try {
      await onPost(text.trim(), channel);
      edit('', 0);
    } catch (error) {
      setFailure(messageOf(error) || t('Couldn’t post. Try again.'));
    } finally {
      setPosting(false);
    }
  };
  const keyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.nativeEvent.isComposing) return;
    if (chosen && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
      event.preventDefault();
      setPicked(index => (Math.min(index, offered.length - 1) + (event.key === 'ArrowDown' ? 1 : offered.length - 1)) % offered.length);
    } else if (chosen && (event.key === 'Enter' || event.key === 'Tab') && !event.shiftKey) {
      event.preventDefault();
      mention(chosen);
    } else if (chosen && event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      setPickerDismissed(true);
    } else if (event.key === 'Enter' && !event.shiftKey && !event.altKey) {
      event.preventDefault();
      void post();
    }
  };
  return (
    <form className="swarm-composer" aria-label={t('Post to the board')} onSubmit={event => (event.preventDefault(), void post())}>
      {chosen ? (
        <div className="swarm-composer__mentions" role="listbox" aria-label={t('Mention')}>
          {offered.map(name => (
            <button key={name} type="button" role="option" tabIndex={-1} aria-selected={name === chosen} className="kit-menu__item kit-menu__item--small"
              onMouseDown={event => event.preventDefault()} onClick={() => mention(name)}>
              {name === 'all' ? <AtSign size={16} strokeWidth={1.75} aria-hidden /> : <Avatar name={name} state={members.find(each => each.name === name)?.state} size="sm" />}
              <span dir="ltr">{name === 'all' ? '@all' : name}</span>
              {name === 'all' ? <span className="swarm-composer__hint">{t('Everyone')}</span> : null}
            </button>
          ))}
        </div>
      ) : null}
      <div className="swarm-composer__field">
        <textarea ref={field} rows={1} maxLength={65536} value={text} aria-label={channel ? t('Post to #{1}', channel) : t('Post to the board')}
          placeholder={channel ? t('Post to #{1}', channel) : t('Post to the board')} aria-invalid={failure ? true : undefined}
          onChange={event => edit(event.target.value, event.target.selectionStart)} onSelect={event => setCaret(event.currentTarget.selectionStart)}
          onKeyDown={keyDown} onBlur={() => setPickerDismissed(true)} onFocus={() => setPickerDismissed(false)} />
        <button type="button" className="kit-button kit-button--ghost kit-button--icon-sm" aria-label={t('Mention a member')} title={t('Mention a member')} onClick={startMention}>
          <AtSign size={14} strokeWidth={1.75} aria-hidden />
        </button>
        <button type="submit" className="kit-button kit-button--default kit-button--icon-sm swarm-composer__send" aria-label={t('Post')} title={t('Post')} aria-busy={isPosting || undefined} disabled={!canPost}>
          {isPosting ? <span className="kit-spinner" aria-hidden /> : <ArrowUp size={14} strokeWidth={1.75} aria-hidden />}
        </button>
      </div>
      {failure ? <p className="swarm-composer__error" role="alert">{failure}</p> : null}
    </form>
  );
}

function FeedRow({item, byName, actions, now, onOpenChat, searching}: {item: FeedItem; searching: boolean; byName: ReadonlyMap<string, SwarmMember>; actions: TextActions; now: number; onOpenChat(sessionId: string): void}) {
  if (item.type === 'unread') {
    return <li className="swarm-unread" role="separator"><span>{t('New since you looked')}</span></li>;
  }
  const {message} = item;
  const author = byName.get(message.agent);
  if (item.type === 'control') {
    // Aux's own notice that a member waits on the person carries the way to them: the member's chat, where it is answered.
    const waiter = message.kind === 'system' && NEEDS_YOU.test(message.text) && author && author.state !== 'killed' ? author : undefined;
    return (
      <li id={postId(message.seq)} className="swarm-control" role="separator">
        <span>
          {message.kind === 'control' ? <Hash size={12} strokeWidth={2} aria-hidden /> : null}
          {message.kind === 'system' ? <span className="swarm-control__line"><Runs text={message.text} actions={actions} /></span> : message.text}
          {waiter ? (
            <button type="button" className="kit-button kit-button--secondary kit-button--sm swarm-control__open" onClick={() => onOpenChat(waiter.sessionId)}>
              <MessageSquare size={14} strokeWidth={1.75} aria-hidden />{t('Open {1}\'s chat', waiter.name)}
            </button>
          ) : null}
        </span>
      </li>
    );
  }
  const time = new Date(message.time);
  const channel = message.channel || 'main';
  return (
    <li id={postId(message.seq)} className="swarm-post" data-kind={message.kind} data-continued={item.isContinued || undefined}>
      <div className="swarm-post__gutter">
        {item.isContinued ? null : <Avatar name={message.agent} state={author?.state} size="md" />}
      </div>
      <div className="swarm-post__body">
        {item.isContinued ? null : (
          <header className="swarm-post__head">
            <span className="swarm-post__name" dir="ltr">{message.agent}</span>
            {author && author.role !== message.agent ? <RoleBadge role={author.role} /> : null}
            {message.kind === 'brief' ? <span className="swarm-post__label">{t('Brief')}</span> : null}
            {channel !== 'main' ? <span className="swarm-post__channel"><Hash size={11} strokeWidth={2} aria-hidden />{channel}</span> : null}
            <time className="swarm-post__time" dateTime={message.time} title={Number.isNaN(time.getTime()) ? message.time : time.toLocaleString()}>{ago(message.time, now)}</time>
            <span className="swarm-post__seq" dir="ltr">#{message.seq}</span>
          </header>
        )}
        <div className="swarm-post__content">
          {message.kind === 'brief' && !searching ? (
            <details className="swarm-post__brief">
              <summary>{previewOf(message.text, 84) || t('Brief')}</summary>
              <PostText text={message.text} actions={actions} />
            </details>
          ) : <PostText text={message.text} actions={actions} />}
        </div>
      </div>
    </li>
  );
}
