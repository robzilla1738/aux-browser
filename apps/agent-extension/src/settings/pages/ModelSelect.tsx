import {Check, ChevronsUpDown, Search} from 'lucide-react';
import {useEffect, useId, useLayoutEffect, useRef, useState} from 'react';
import {matchesModel} from '../../chat/composer/models.ts';
import {ProviderLogo} from '../../kit/ProviderLogo.tsx';
import {useMenuBounds} from '../../kit/use-menu-bounds.ts';
import {t} from '../../strings/t.ts';
import {Select} from '../kit/Kit.tsx';
import type {ModelOption} from './models-page.ts';

type Props = {label: string; value: string | undefined; options: readonly ModelOption[]; placeholder?: string; isDisabled?: boolean; onChange(value: string): void};

export function ModelSelect(props: Props) {
  return props.options.length <= 5 ? <Select {...props} /> : <SearchableModelSelect {...props} />;
}

export function SearchableModelSelect({label, value, options, placeholder, isDisabled, onChange}: Props) {
  const id = useId();
  const [isOpen, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [active, setActive] = useState<number>();
  const input = useRef<HTMLInputElement>(null);
  const {trigger, popup} = useMenuBounds(isOpen, 248, 320, 'below');
  const chosen = options.find(option => option.value === value)?.label ?? placeholder;
  const matches = isOpen ? options.filter(option => matchesModel(query, option.label, option.value)) : [];
  const groups = Map.groupBy(matches, option => option.model?.provider);
  const visible = [...groups.values()].flat();
  const optionIds = new Map(visible.map((option, index) => [option.value, `${id}-option-${index}`]));
  const activeAt = active ?? Math.max(0, visible.findIndex(option => option.value === value));
  const activeOption = visible[activeAt];
  const activeId = activeOption && optionIds.get(activeOption.value);
  useLayoutEffect(() => {
    if (!isOpen) return;
    // beforetoggle can render the field before the popover is in the top layer.
    const frame = window.requestAnimationFrame(() => input.current?.focus());
    return () => window.cancelAnimationFrame(frame);
  }, [isOpen]);
  useEffect(() => { if (activeId) document.getElementById(activeId)?.scrollIntoView({block: 'nearest'}); }, [activeId, query]);
  const dismiss = () => {
    popup.current?.hidePopover();
    window.requestAnimationFrame(() => trigger.current?.focus({preventScroll: true}));
  };
  const select = (key: string) => {
    onChange(key);
    dismiss();
  };
  return <>
    <button type="button" ref={trigger} className="kit-select settings-model-trigger" aria-label={label + (chosen ? ', ' + chosen : '')} title={chosen} disabled={isDisabled} popoverTarget={id} aria-haspopup="dialog" aria-expanded={isOpen}>
      <span>{chosen}</span><ChevronsUpDown size={14} aria-hidden />
    </button>
    <div id={id} ref={popup} popover="auto" className="kit-menu settings-model-menu" role="dialog" aria-label={label}
      onBeforeToggle={event => {
        const opening = event.newState === 'open';
        setOpen(opening);
        if (opening) {
          setQuery('');
          setActive(undefined);
        }
      }}
      onKeyDown={event => {
        if (event.key !== 'Escape') return;
        event.preventDefault();
        dismiss();
      }}>
      {isOpen && <>
        <label className="kit-menu__search-row">
          <Search size={16} aria-hidden />
          <input ref={input} className="kit-menu__search" role="combobox" aria-label={t('Search models')} placeholder={t('Search models')} aria-controls={id + '-list'} aria-autocomplete="list" aria-expanded aria-activedescendant={activeId} value={query}
            onChange={event => { setQuery(event.target.value); setActive(0); }}
            onKeyDown={event => {
              if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
                event.preventDefault();
                setActive(Math.max(0, Math.min(visible.length - 1, activeAt + (event.key === 'ArrowDown' ? 1 : -1))));
              } else if (event.key === 'Enter' && !event.nativeEvent.isComposing && activeOption) {
                event.preventDefault();
                select(activeOption.value);
              }
            }} />
        </label>
        <div id={id + '-list'} className="kit-menu__list" role="listbox" aria-label={label}>
          {[...groups].map(([provider, items]) => {
            const name = items[0]?.model?.providerName;
            return (
              <div key={provider ?? ''} role={name ? 'group' : 'presentation'} aria-label={name}>
                {provider && name && <div className="kit-menu__label kit-menu__label--provider" aria-hidden><ProviderLogo provider={provider} size={16} /><span title={name}>{name}</span></div>}
                {items.map(option => {
                  const optionId = optionIds.get(option.value);
                  return (
                    <button type="button" key={option.value} id={optionId} role="option" tabIndex={-1} aria-selected={option.value === value} data-active={optionId === activeId || undefined} className="kit-menu__item kit-menu__item--small" onClick={() => select(option.value)}>
                      <span title={option.label}>{option.model?.name ?? option.label}</span>{option.model?.deprecated && <span className="kit-menu__model-tag">{t('Deprecated')}</span>}{option.value === value && <Check className="kit-menu__check" size={15} aria-hidden />}
                    </button>
                  );
                })}
              </div>
            );
          })}
        </div>
        {!visible.length && <p role="status" className="kit-menu__empty">{t('No matching models')}</p>}
      </>}
    </div>
  </>;
}
