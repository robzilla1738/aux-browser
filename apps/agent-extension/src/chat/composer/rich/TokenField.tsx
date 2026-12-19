import {useContext, useEffect, useRef, useState} from 'react';
import {movedSelection} from '../menus.ts';
import {t} from '../../../strings/t.ts';
import {RichEditorContext, RichField, type RichHandle, type RichModule} from './RichField.tsx';
import {braceQuery, type Token} from './query.ts';

export type Offer = {id: string; token: string; label: string};

export function TokenField({text, onText, label, placeholder, offered, isSingleLine}: {text: string; onText(text: string): void; label: string; placeholder: string; offered(query: string): readonly Offer[]; isSingleLine: boolean}) {
  const load = useContext(RichEditorContext);
  const [module, setModule] = useState<RichModule>();
  useEffect(() => void load?.().then(setModule, () => {}), [load]);
  const handle = useRef<RichHandle>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const [caret, setCaret] = useState(text.length);
  const [chosen, setChosen] = useState(0);
  const [isDismissed, setDismissed] = useState(false);
  const query = isDismissed ? undefined : braceQuery(text, caret);
  const offers = query === undefined ? [] : offered(query);
  const selected = Math.min(chosen, Math.max(offers.length - 1, 0));
  const tokens: Token[] = offered('').map(offer => ({id: offer.id, type: 'placeholder', name: offer.label, label: offer.label}));
  const insert = (offer: Offer) => handle.current?.insertToken({id: offer.id, type: 'placeholder', name: offer.label, label: offer.label}, (query?.length ?? 0) + 1);
  useEffect(() => {
    listRef.current?.querySelector<HTMLElement>('[aria-selected="true"]')?.scrollIntoView({block: 'nearest'});
  }, [selected, query]);
  // ↑ and ↓ move, Return or Tab inserts, Escape closes the list only.
  const onKey = (event: KeyboardEvent) => {
    if (query === undefined || event.isComposing) return false;
    if (event.key === 'Escape') return event.preventDefault(), event.stopPropagation(), setDismissed(true), true;
    if (!offers.length) return false;
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') return event.preventDefault(), setChosen(movedSelection(selected, offers.length, event.key === 'ArrowDown' ? 1 : -1)), true;
    if (event.key === 'Enter' || event.key === 'Tab') return event.preventDefault(), insert(offers[selected]!), true;
    return false;
  };
  const list =
    query === undefined ? null : (
      <div ref={listRef} className="token-field__list" role="listbox" aria-label={t('Placeholders')}>
        {offers.length ? (
          offers.map((offer, index) => (
            <button key={offer.id} type="button" role="option" aria-selected={index === selected} className="kit-menu__item" onPointerDown={event => event.preventDefault()} onClick={() => insert(offer)}>
              {offer.label}
            </button>
          ))
        ) : (
          <p className="token-field__none">{t('No placeholders found')}</p>
        )}
      </div>
    );
  if (!module) {
    const shared = {className: 'kit-input', 'aria-label': label, placeholder, value: text, onChange: (event: {target: HTMLInputElement | HTMLTextAreaElement}) => onText(event.target.value)};
    return isSingleLine ? <input {...shared} onKeyDown={event => (event.key === 'Enter' ? event.preventDefault() : undefined)} /> : <textarea {...shared} className="kit-input settings-textarea" />;
  }
  return (
    <div className="token-field" data-single-line={isSingleLine || undefined} aria-label={label}>
      <RichField
        module={module}
        handle={handle}
        text={text}
        placeholder={placeholder}
        longTextFrom={Number.POSITIVE_INFINITY}
        tokens={tokens}
        isSingleLine={isSingleLine}
        enterBreaksLine={!isSingleLine}
        onKey={onKey}
        onChange={(next, at) => (onText(next), setCaret(at), setChosen(0), setDismissed(false))}
        onCaret={setCaret}
        onFiles={() => {}}
        onLongText={() => {}}
      />
      {list}
    </div>
  );
}
