import {ChevronLeft, ChevronRight} from 'lucide-react';
import {useContext, useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode, type SyntheticEvent} from 'react';
import {createPortal} from 'react-dom';
import {refsOf, siteOf} from '../citations.ts';
import {faviconOf} from '../../platform/favicon.ts';
import {cardPlace, type Side} from './citation-place.ts';
import {useHoverCard} from './use-hover-card.ts';
import {t} from '../../strings/t.ts';
import {isElementRtl} from '../../strings/dir.ts';
import {CitationSourcesContext} from './citation-context.ts';
import {useLinkOpen} from './WebLink.tsx';

const favicon = (url: string) => faviconOf(url, 16);
/** A press on the pager turns the card: it is not a press on the source. */
const keep = (event: SyntheticEvent) => event.stopPropagation();

export function Citation({refs, children}: {refs?: string; children?: ReactNode}) {
  const index = useContext(CitationSourcesContext);
  const sources = refsOf(refs).flatMap(ref => (index[ref] ? [index[ref]] : []));
  const [isOpen, setOpen] = useState(false);
  const [at, setAt] = useState(0);
  const hover = useHoverCard(setOpen);
  const source = sources[Math.min(at, sources.length - 1)];
  const link = useLinkOpen(source?.url, () => setOpen(false));
  const chip = useRef<HTMLButtonElement>(null);
  const card = useRef<HTMLSpanElement>(null);
  const side = useRef<Side>(undefined);
  // The card is on the page's body, apart from the chip in the tab order, so the keys carry focus between them: Tab from
  // the chip goes into the card, and Shift-Tab out of its first control or Tab past its last comes back to the chip.
  // The source's menu, also on the body, is part of the citation while it is open.
  const isWithin = (target: EventTarget | null) => target instanceof Node && (chip.current?.parentElement?.contains(target) || card.current?.contains(target) || link.holds(target));
  // The pager button that reaches the end goes disabled and drops its focus: the card stays, and the other button takes it.
  const turned = useRef(false);
  useEffect(() => {
    if (turned.current) card.current?.querySelector<HTMLElement>('.chat-citation__pager button:not(:disabled)')?.focus();
    turned.current = false;
  }, [at]);
  const turn = (to: number) => (turned.current = true, setAt(to));
  const stops = () => [...(card.current?.querySelectorAll<HTMLElement>('a[href], button:not(:disabled)') ?? [])];
  // Enter presses the chip, which opens its source, so the keyboard has its own way to the card: it opens as the focus
  // arrives by key, Space opens and closes it, and ↓ opens it.
  const onChipKey = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (event.key === ' ' || event.key === 'ArrowDown') return (event.preventDefault(), setOpen(event.key === 'ArrowDown' || !isOpen));
    const first = isOpen && event.key === 'Tab' && !event.shiftKey ? stops()[0] : undefined;
    if (first) (event.preventDefault(), first.focus());
  };
  const withinCard = (event: KeyboardEvent<HTMLSpanElement>) => {
    if (event.key !== 'Tab') return;
    const all = stops(), at = all.indexOf(event.target as HTMLElement);
    if (event.shiftKey ? at <= 0 : at === all.length - 1) (event.preventDefault(), event.shiftKey ? undefined : setOpen(false), chip.current?.focus());
  };
  // The card lives on the page's body so a narrow column can't clip it, and follows the chip while it's open.
  useLayoutEffect(() => {
    const anchor = chip.current, pane = card.current, view = anchor?.ownerDocument.defaultView;
    if (!isOpen || !anchor || !pane || !view) return void (side.current = undefined);
    const place = () => {
      const {left, top, side: placed} = cardPlace(anchor.getBoundingClientRect(), pane.getBoundingClientRect(), {width: view.innerWidth, height: view.innerHeight}, side.current, isElementRtl(anchor) ? 'rtl' : 'ltr');
      side.current = placed;
      Object.assign(pane.style, {left: `${left}px`, top: `${top}px`});
    };
    place();
    view.addEventListener('resize', place);
    view.addEventListener('scroll', place, true);
    return () => (view.removeEventListener('resize', place), view.removeEventListener('scroll', place, true));
  }, [isOpen, at]);
  // A citation whose refs match no source is its text alone.
  if (!source) return <>{children}</>;
  const label = sources.length === 1 ? t('1 citation source') : t('{1} citation sources', sources.length);
  return (
    <>
      {children}
      <span className="chat-citation" data-find-ignore {...hover} onKeyDown={event => (event.key === 'Escape' && isOpen ? (event.stopPropagation(), setOpen(false), chip.current?.focus()) : undefined)}>
        <button ref={chip} type="button" className="chat-citation__chip" aria-label={label} aria-expanded={isOpen} {...link.on} onKeyDown={onChipKey} onFocus={event => (isWithin(event.relatedTarget) || !event.currentTarget.matches(':focus-visible') ? undefined : setOpen(true))} onBlur={event => (isWithin(event.relatedTarget) ? undefined : setOpen(false))}>
          <span className="chat-citation__site" dir="ltr">{siteOf(sources[0]!.url)}</span>
          {sources.length > 1 ? <span>+{sources.length - 1}</span> : null}
        </button>
        {isOpen ? createPortal(
          <span ref={card} className="chat-citation__card" role="dialog" aria-label={label} {...link.on} onKeyDown={withinCard} onBlur={event => (isWithin(event.relatedTarget) || (event.target as HTMLButtonElement).disabled ? undefined : setOpen(false))}>
            {sources.length > 1 ? (
              <span className="chat-citation__pager" onClick={keep} onAuxClick={keep}>
                <button type="button" className="kit-button kit-button--ghost kit-button--icon-sm kit-button--pill" aria-label={t('Previous source')} disabled={at === 0} onClick={() => turn(at - 1)}>
                  <ChevronLeft size={16} strokeWidth={1.75} aria-hidden />
                </button>
                <span className="chat-citation__count">{t('{1} of {2}', at + 1, sources.length)}</span>
                <button type="button" className="kit-button kit-button--ghost kit-button--icon-sm kit-button--pill" aria-label={t('Next source')} disabled={at >= sources.length - 1} onClick={() => turn(at + 1)}>
                  <ChevronRight size={16} strokeWidth={1.75} aria-hidden />
                </button>
              </span>
            ) : null}
            <a className="chat-citation__source" href={source.url} target="_blank" rel="noreferrer">
              <span className="chat-citation__line">
                {favicon(source.url) ? <img src={favicon(source.url)} alt="" width={16} height={16} /> : null}
                <span dir="ltr">{siteOf(source.url)}</span>
                {source.publishDate ? <span className="chat-citation__date">{source.publishDate}</span> : null}
              </span>
              <span className="chat-citation__title">{source.title || siteOf(source.url)}</span>
              {source.excerpt ? <span className="chat-citation__excerpt">{source.excerpt}</span> : null}
            </a>
          </span>,
          chip.current?.ownerDocument.body ?? document.body,
        ) : null}
        {link.menu}
      </span>
    </>
  );
}
