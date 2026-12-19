import {Brain, ChevronRight} from 'lucide-react';
import {useId, useRef, useState} from 'react';
import {DeferredFileMark} from '../../kit/DeferredFileMark.tsx';
import {useMenuBounds} from '../../kit/use-menu-bounds.ts';
import {memorySaved} from '../memory-summary.ts';
import {useHoverCard} from './use-hover-card.ts';
import {t} from '../../strings/t.ts';

const WIDTH = 300;
const MOST_HIGH = 360;

/** Closed; open while the pointer rests on it (`peek`); or held open by a press or the keyboard until dismissed. */
type State = 'closed' | 'peek' | 'held';

export function MemoryMark({summary, files, onOpen}: {summary: string; files: readonly string[]; onOpen: ((path: string) => void) | undefined}) {
  const id = useId();
  const [state, setState] = useState<State>('closed');
  const byKeyboard = useRef(false);
  const {trigger, popup} = useMenuBounds(state !== 'closed', WIDTH, MOST_HIGH, 'above-start');
  const saved = memorySaved(summary, files);
  const show = (next: State) => {
    const card = popup.current;
    if (card && !card.matches(':popover-open')) card.showPopover();
    setState(next);
  };
  const hide = () => popup.current?.matches(':popover-open') && popup.current.hidePopover();
  // The pointer opens it after a short rest and closes it after a short leave, unless a press or a key is holding it.
  const hover = useHoverCard(isOpen => (isOpen ? state === 'closed' && show('peek') : state === 'peek' && hide()));
  if (!saved) return null;
  const title = saved.count === undefined ? t('Memory updated') : saved.count === 1 ? t('Saved 1 memory') : t('Saved {1} memories', saved.count);
  const open = (file: string) => (hide(), onOpen?.(`memories/files?${new URLSearchParams({path: file})}`));
  return (
    <span className="chat-memory" {...hover}>
      <button
        ref={trigger}
        type="button"
        className="kit-button kit-button--ghost kit-button--icon-xs"
        aria-label={title}
        aria-haspopup="dialog"
        aria-expanded={state !== 'closed'}
        // The trigger is the popover's invoker, so a press on it is not a press outside, and it toggles the card: closed, it
        // opens held; held, it closes. Open under the pointer, the press holds it instead of closing it.
        popoverTarget={id}
        onClick={event => {
          byKeyboard.current = event.detail === 0;
          if (state === 'peek') event.preventDefault();
          if (state !== 'held') setState('held');
        }}
        onBlur={event => (event.relatedTarget && !popup.current?.contains(event.relatedTarget as Node) ? hide() : undefined)}
      >
        <Brain size={14} strokeWidth={1.75} aria-hidden />
      </button>
      <div
        ref={popup}
        id={id}
        popover="hint"
        role="dialog"
        aria-labelledby={`${id}-title`}
        className="kit-menu chat-memory__card"
        onBeforeToggle={event => event.newState === 'closed' && setState('closed')}
        onToggle={event => {
          // Opened from the keyboard, the keyboard goes in: Tab and Shift-Tab move through it, Escape gives it back.
          if (event.newState === 'open' && byKeyboard.current) event.currentTarget.querySelector<HTMLElement>('button')?.focus();
          byKeyboard.current = false;
        }}
        onBlur={event => {
          const to = event.relatedTarget as Node | null;
          if (to && !event.currentTarget.contains(to) && to !== trigger.current) hide();
        }}
      >
        <h2 id={`${id}-title`} className="chat-memory__title">{title}</h2>
        {saved.titles.length ? (
          <ul className="chat-memory__list">
            {saved.titles.map((memory, index) => (
              // Cut at three lines; the whole of it is the row's own text (read out) and its tooltip.
              <li key={index} className="chat-memory__item" title={memory}>
                {memory}
              </li>
            ))}
          </ul>
        ) : null}
        {files.length ? <hr className="kit-menu__separator" /> : null}
        {files.map(file => (
          <button key={file} type="button" className="kit-menu__item chat-memory__file" title={file} disabled={!onOpen} onClick={() => open(file)}>
            <DeferredFileMark path={file} size={16} />
            <span className="kit-menu__name">{file.split('/').at(-1)}</span>
            <ChevronRight className="chat-memory__chevron" size={14} strokeWidth={1.75} aria-hidden />
          </button>
        ))}
      </div>
    </span>
  );
}
