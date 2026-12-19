import {Check, CircleAlert, Link, PictureInPicture2, SquareArrowOutUpRight} from 'lucide-react';
import {useContext, useEffect, useLayoutEffect, useRef, useState, type ComponentProps, type KeyboardEvent, type MouseEvent, type ReactNode, type RefObject} from 'react';
import {createPortal} from 'react-dom';
import {moveBetweenItems} from '../../kit/menu-keys.ts';
import {menuPosition} from '../../kit/menu-position.ts';
import {isWebAddress, linkTarget, openLink, type LinkTarget} from '../../platform/link-open.ts';
import {t} from '../../strings/t.ts';
import {isElementRtl} from '../../strings/dir.ts';
import {FileActionsContext} from './changed-files.ts';
import {copyText} from './CopyButton.tsx';

type Presses = {onClick?(event: MouseEvent): void; onAuxClick?(event: MouseEvent): void; onContextMenu?(event: MouseEvent): void};
type Asked = {x: number; y: number; from: Element | null};

/** What opens `url` from an element: `on`, its presses (a click by the browser's rules, the middle button, the menu on
 * a right-click); `menu`, drawn beside it; `holds`, whether a node is in that menu, for an element that closes when the
 * focus leaves it. An address that is not a web page's gets none of it. `onOpened`: after the page was sent anywhere. */
export function useLinkOpen(url: string | undefined, onOpened?: () => void): {on: Presses; menu: ReactNode; holds(target: EventTarget | null): boolean} {
  const [asked, setAsked] = useState<Asked>();
  const pane = useRef<HTMLDivElement>(null);
  if (!isWebAddress(url)) return {on: {}, menu: null, holds: () => false};
  const open = (target: LinkTarget) => (openLink(url, target), onOpened?.());
  // The browser's own handling is stopped for each press taken here, so a link never opens twice.
  const press = (event: MouseEvent) => {
    const target = linkTarget(event);
    if (target) (event.preventDefault(), open(target));
  };
  // The focus goes back where it was, unless it already left the menu for somewhere else.
  const close = () => {
    if (pane.current?.contains(document.activeElement) && asked?.from instanceof HTMLElement) asked.from.focus();
    setAsked(undefined);
  };
  return {
    on: {onClick: press, onAuxClick: press, onContextMenu: event => (event.preventDefault(), setAsked({x: event.clientX, y: event.clientY, from: document.activeElement}))},
    menu: asked ? <LinkMenu pane={pane} url={url} at={asked} onOpen={target => (close(), open(target))} onClose={close} /> : null,
    holds: target => target instanceof Node && pane.current?.contains(target) === true,
  };
}

/** A link to a web page, opened as every link in a chat is; any other address is the plain link it was. */
export function WebLink({href, children, ...rest}: ComponentProps<'a'>) {
  const link = useLinkOpen(href);
  return (
    <>
      <a href={href} target="_blank" rel="noreferrer" {...rest} {...link.on}>
        {children}
      </a>
      {link.menu}
    </>
  );
}

/** How long a menu with no toaster behind it shows what Copy link did before it closes. */
const SAID_MS = 1_200;

/** The menu of a link, at the pointer: the kit's menu on the page's body, over whatever card the link is in. It takes
 * the focus, so the arrow keys reach its rows, and closes on Escape, a press outside it and the focus leaving. */
function LinkMenu({pane, url, at, onOpen, onClose}: {pane: RefObject<HTMLDivElement | null>; url: string; at: {x: number; y: number}; onOpen(target: LinkTarget): void; onClose(): void}) {
  // The chat's toaster is its files' (a page that has one); without it the row itself says what happened.
  const toast = useContext(FileActionsContext)?.toast;
  const [said, setSaid] = useState<{kind: 'success' | 'error'; words: string}>();
  useLayoutEffect(() => {
    const menu = pane.current!, page = menu.ownerDocument;
    menu.showPopover?.();
    const {left, top, maxHeight} = menuPosition({left: at.x, right: at.x, top: at.y, bottom: at.y}, menu.getBoundingClientRect(), {width: page.documentElement.clientWidth, height: page.documentElement.clientHeight}, 'below', isElementRtl(menu) ? 'rtl' : 'ltr');
    Object.assign(menu.style, {inset: 'auto', left: `${left}px`, top: `${top}px`, maxHeight: `${maxHeight}px`, positionTryFallbacks: 'none'});
    menu.focus({preventScroll: true});
    const outside = (event: Event) => (event.target instanceof Node && menu.contains(event.target) ? undefined : onClose());
    page.addEventListener('pointerdown', outside, true);
    page.defaultView?.addEventListener('resize', onClose);
    return () => (page.removeEventListener('pointerdown', outside, true), page.defaultView?.removeEventListener('resize', onClose));
  }, []);
  useEffect(() => {
    if (!said) return;
    const timer = setTimeout(onClose, SAID_MS);
    return () => clearTimeout(timer);
  }, [said]);
  const say = (kind: 'success' | 'error', words: string) => (toast ? (onClose(), toast(kind, words)) : setSaid({kind, words}));
  const keys = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Escape' || event.key === 'Tab') return (event.preventDefault(), event.stopPropagation(), onClose());
    if (event.target !== event.currentTarget) return moveBetweenItems(event);
    // Nothing is chosen as the menu opens: ↓ takes its first row and ↑ its last.
    const rows = [...event.currentTarget.querySelectorAll<HTMLElement>('.kit-menu__item')];
    const row = event.key === 'ArrowDown' || event.key === 'Home' ? rows[0] : event.key === 'ArrowUp' || event.key === 'End' ? rows.at(-1) : undefined;
    if (row) (event.preventDefault(), row.focus());
  };
  const SaidIcon = said?.kind === 'success' ? Check : said ? CircleAlert : Link;
  return createPortal(
    <div ref={pane} popover="manual" role="menu" tabIndex={-1} className="kit-menu chat-link-menu" onKeyDown={keys} onBlur={event => (event.currentTarget.contains(event.relatedTarget) ? undefined : onClose())} onContextMenu={event => event.preventDefault()}>
      <button type="button" role="menuitem" className="kit-menu__item" onClick={() => onOpen('mini')}>
        <PictureInPicture2 size={16} strokeWidth={1.75} aria-hidden />
        {t('Open in Little Aux')}
      </button>
      <button type="button" role="menuitem" className="kit-menu__item" onClick={() => onOpen('foreground-tab')}>
        <SquareArrowOutUpRight size={16} strokeWidth={1.75} aria-hidden />
        {t('Open in new tab')}
      </button>
      <div className="kit-menu__separator" role="separator" />
      <button type="button" role="menuitem" className="kit-menu__item" onClick={() => void copyText(url).then(() => say('success', t('Link copied')), () => say('error', t('Could not copy the link.')))}>
        <SaidIcon size={16} strokeWidth={1.75} aria-hidden />
        {said?.words ?? t('Copy link')}
      </button>
    </div>,
    document.body,
  );
}
