// Lazy-loaded bodies for the composer's footer menus (Access, Model, and +).
// Kept out of Menus.tsx so closed menus do not load their rows, search state, preferences store, or menu-only icons on first paint.
import './parameters.css';
import {AlertTriangle, Archive, ArrowUpRight, History, Check, ChevronLeft, ChevronRight, Columns2, Eye, EyeOff, Flag, FolderInput, FolderOpen, Gauge, Ghost, Layers, Paperclip, Plug, Plus, RotateCcw, Scan, Search, SlidersHorizontal, Star, Video, Zap, ClipboardList} from 'lucide-react';
import {useContext, useEffect, useId, useLayoutEffect, useRef, useState, type CSSProperties, type KeyboardEvent, type ReactNode} from 'react';
import type {ProviderSetting} from '../../../../../shared/assistant-stream.ts';
import {isElementRtl} from '../../../strings/dir.ts';
import {t} from '../../../strings/t.ts';
import {MenuShortcut, menuShortcutAttrs} from '../../../kit/menu-keys.ts';
import {ProviderLogo} from '../../../kit/ProviderLogo.tsx';
import {useMenuFlyout} from '../../../kit/use-flyout-hover.ts';
import {finalConfirmHint, isFinalConfirmLocked, withFinalConfirm, withMode, type Access} from '../access.ts';
import {chosenModel, fastModeState, hasHiddenModels, isNamedCodexConnection, matchesModel, MAX_COMPARED, modelGroups, modelOf, offeredModels, THINKING_WORDS, toggled, toggledCompare, toggledVisibility, type AvailableModel, type ModelChoice, type ModelPreferences} from '../models.ts';
import {namedProject, pickerRows} from '../projects.ts';
import {useModelPreferences} from '../use-model-preferences.ts';
import {ACCESS_MODES, effortOf, MenuSurfaceContext, useMenuClose, type AttachChoices, type CompareChoice, type OtherModelChoice, type PlanSwitch, type RuntimeOptions, type ServiceTier, type ProjectChoice, type ProjectChooser, type ProjectPicker, type WorkingIn} from './Menus.tsx';

const MODEL_LIST_WIDTH = 216;
const EFFORT_WIDTH = 240;
const PARAMETERS_WIDTH = 240;
type ModelRow = ReturnType<typeof modelGroups>[number]['rows'][number];

/** A Project's row inside the menu: its name, cut where it is long, and its chats' count when there are any. */
function ProjectLabel({project, isCurrent}: {project: ProjectChoice; isCurrent: boolean}) {
  return (
    <>
      <Layers size={16} strokeWidth={1.75} aria-hidden />
      <span className="kit-menu__name">{project.name}</span>
      {project.count ? <span className="kit-menu__count" aria-label={t('{1} chats', project.count)}>{project.count}</span> : null}
      {isCurrent ? <Check className="kit-menu__check" size={16} strokeWidth={1.75} aria-hidden /> : null}
    </>
  );
}

/** The picker's rows: a field that filters as it is typed in, the Projects, and the row that makes one. The keyboard
 * stays in the field: the arrows move the marked row and Enter takes it. With words that name no Project, that row is
 * the one that opens the creation dialog with that name. */
function ProjectPickerRows({projects, current, picker, onChoose}: {projects: readonly ProjectChoice[]; current: string | null; picker: ProjectPicker; onChoose(projectId: string): void}) {
  const close = useMenuClose();
  const listId = useId();
  const field = useRef<HTMLInputElement>(null);
  const [typed, setTyped] = useState('');
  const [marked, setMarked] = useState(0);
  const {shown, makes} = pickerRows(projects, typed);
  const last = shown.length;
  const at = Math.min(marked, last);
  useEffect(() => {
    field.current?.focus();
  }, []);
  const choose = (projectId: string) => {
    // Choosing the chat's own Project again would leave it (the menu's rule): from the picker it stays chosen.
    if (projectId !== current) onChoose(projectId);
    close();
    picker.onChosen();
  };
  const make = () => {
    const existing = namedProject(projects, typed);
    if (existing) return choose(existing.id);
    close();
    picker.create(typed.trim());
  };
  const take = () => (at < last ? choose(shown[at]!.id) : void make());
  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      setMarked((at + (event.key === 'ArrowDown' ? 1 : last)) % (last + 1));
    } else if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
      event.preventDefault();
      take();
    }
  };
  return (
    <>
      <label className="kit-menu__search-row">
        <Search size={14} strokeWidth={1.75} aria-hidden />
        <input
          ref={field}
          type="text"
          role="combobox"
          aria-expanded
          aria-controls={listId}
          aria-activedescendant={`${listId}-${at}`}
          aria-autocomplete="list"
          className="kit-menu__search"
          value={typed}
          aria-label={t('Search projects')}
          placeholder={t('Search projects')}
          onChange={event => (setTyped(event.target.value), setMarked(0))}
          onKeyDown={onKeyDown}
        />
      </label>
      <hr className="kit-menu__separator" />
      <div id={listId} role="listbox" aria-label={t('Projects')} className="kit-menu__list">
        {shown.map((each, index) => (
          <button key={each.id} id={`${listId}-${index}`} type="button" role="option" aria-selected={index === at} tabIndex={-1} className="kit-menu__item" onPointerMove={() => setMarked(index)} onClick={() => choose(each.id)}>
            <ProjectLabel project={each} isCurrent={each.id === current} />
          </button>
        ))}
        <button id={`${listId}-${last}`} type="button" role="option" aria-selected={at === last} tabIndex={-1} className="kit-menu__item" onPointerMove={() => setMarked(last)} onClick={() => void make()}>
          <Plus size={16} strokeWidth={1.75} aria-hidden />
          <span className="kit-menu__name">{makes ? t('Create “{1}”', makes) : t('New project…')}</span>
        </button>
      </div>
    </>
  );
}

/** The Projects as a list to choose from: none, or one of the account's; choosing the current one again leaves it. */
function ProjectRows({projects, current, onChoose}: {projects: readonly ProjectChoice[]; current: string | null; onChoose(projectId: string): void}) {
  const close = useMenuClose();
  return (
    <div role="radiogroup" aria-label={t('Projects')}>
      {projects.map(each => (
        <button key={each.id} type="button" role="radio" aria-checked={each.id === current} className="kit-menu__item" onClick={() => (onChoose(each.id), close())}>
          <ProjectLabel project={each} isCurrent={each.id === current} />
        </button>
      ))}
    </div>
  );
}

export function AccessRows({access, plan, onChange}: {access: Access; plan?: PlanSwitch | undefined; onChange(access: Access): void}) {
  return (
    <>
      <div className="kit-menu__label">{t('Access')}</div>
      <div role="radiogroup" aria-label={t('Access')}>
        {ACCESS_MODES.map(option => (
          <button key={option.mode} type="button" role="radio" aria-checked={option.mode === access.mode} className="kit-menu__item" title={option.hint} {...menuShortcutAttrs(option.shortcutKey)} onClick={() => onChange(withMode(access, option.mode))}>
            <option.icon size={16} strokeWidth={1.75} aria-hidden />
            {option.label}
            {option.mode === access.mode ? <Check className="kit-menu__check" size={16} strokeWidth={1.75} aria-hidden /> : null}
            <MenuShortcut shortcutKey={option.shortcutKey} />
          </button>
        ))}
      </div>
      <hr className="kit-menu__separator" />
      <label className="kit-menu__item" title={finalConfirmHint(access)} data-disabled={isFinalConfirmLocked(access)} data-menu-key="c" aria-keyshortcuts="c">
        <Flag size={16} strokeWidth={1.75} aria-hidden />
        {t('Final confirm')}
        <input type="checkbox" role="switch" className="kit-switch" aria-keyshortcuts="c" checked={access.finalConfirm} disabled={isFinalConfirmLocked(access)} onChange={event => onChange(withFinalConfirm(access, event.target.checked))} />
        <MenuShortcut shortcutKey="c" />
      </label>
      {plan ? (
        <label className="kit-menu__item" title={t('The agent plans first and changes nothing. Turn it off when you want the plan carried out.')} data-menu-key="p" aria-keyshortcuts="p">
          <ClipboardList size={16} strokeWidth={1.75} aria-hidden />
          {t('Plan mode')}
          <input type="checkbox" role="switch" className="kit-switch" aria-keyshortcuts="p" checked={plan.isOn} onChange={event => plan.onChange(event.target.checked)} />
          <MenuShortcut shortcutKey="p" />
        </label>
      ) : null}
      {plan?.buildItem}
    </>
  );
}

/* See THIRD_PARTY.md for applicable source credits. */
function ModelRowButtons({row, isUnderFavorites, preferences, comparing, onChoose, onCompare, onPreferences}: {row: ModelRow; isUnderFavorites: boolean; preferences: ModelPreferences; comparing?: {isFull: boolean} | undefined; onChoose(row: ModelRow): void; onCompare?: ((row: ModelRow) => void) | undefined; onPreferences(next: ModelPreferences): void}) {
  const close = useMenuClose();
  const isBlocked = comparing?.isFull === true && !row.isCurrent;
  return (
    <div className="kit-menu__row kit-menu__row--model" data-hidden={row.isHidden && !row.isCurrent}>
      <button type="button" className="kit-menu__item kit-menu__item--small" {...(comparing ? {role: 'menuitemcheckbox', 'aria-checked': row.isCurrent} : {'aria-current': row.isCurrent})} aria-disabled={isBlocked || undefined} title={isBlocked ? t('Compare up to {1} models', MAX_COMPARED) : onCompare ? t('Shift-click to compare in parallel') : undefined} onKeyDown={event => {
        if (event.shiftKey && event.key === 'Enter' && onCompare && !isBlocked) {
          event.preventDefault();
          onCompare(row);
        }
      }} onClick={event => {
        if (comparing || (event.shiftKey && onCompare)) return isBlocked ? undefined : onCompare!(row);
        onChoose(row);
        close();
      }}>
        {isUnderFavorites ? <ProviderLogo provider={row.providerId} size={20} /> : null}
        <span className="kit-menu__model-name" dir="ltr" title={row.name}>{row.name}</span>
        {row.isDeprecated ? <span className="kit-menu__model-tag">{t('Deprecated')}</span> : null}
      </button>
      {/* Under Favorites every row is starred, so the star waits for the pointer there; elsewhere a starred model keeps it. */}
      <button type="button" className="kit-menu__action" data-rests={(row.isFavourite && !isUnderFavorites) || undefined} aria-label={row.isFavourite ? t('Remove from favorites') : t('Add to favorites')} title={row.isFavourite ? t('Remove from favorites') : t('Add to favorites')} aria-pressed={row.isFavourite} onClick={() => onPreferences(toggled(preferences, 'favorites', row.key))}>
        <Star size={14} strokeWidth={1.75} fill={row.isFavourite ? 'currentColor' : 'none'} aria-hidden />
      </button>
      <button type="button" className="kit-menu__action" aria-label={row.isHidden ? t('Show this model') : t('Hide this model')} title={row.isHidden ? t('Show this model') : t('Hide this model')} aria-pressed={row.isHidden} onClick={() => onPreferences(toggledVisibility(preferences, row))}>
        {row.isHidden ? <Eye size={14} strokeWidth={1.75} aria-hidden /> : <EyeOff size={14} strokeWidth={1.75} aria-hidden />}
      </button>
      {row.isCurrent ? <Check className="kit-menu__check" size={16} strokeWidth={1.75} aria-hidden /> : null}
    </div>
  );
}

function ProviderRow({providerId, title, isActive, onActive, models, renderRows}: {providerId: string; title: string; isActive: boolean; onActive(): void; models: ModelRow[]; renderRows(list: ModelRow[]): ReactNode}) {
  const {triggerProps, popupProps, mounted} = useMenuFlyout(MODEL_LIST_WIDTH, 340, {onActive, focus: 'input, [aria-current="true"]'});
  const [query, setQuery] = useState('');
  useEffect(() => { if (!mounted) setQuery(''); }, [mounted]);
  const filtered = mounted ? models.filter(row => matchesModel(query, row.name, row.modelId)) : [];
  return (
    <>
      <button type="button" className="kit-menu__item kit-menu__item--small kit-menu__provider" data-active={isActive || undefined} {...triggerProps}>
        <ProviderLogo provider={providerId} size={20} />
        <span>{title}</span>
        <ChevronRight className="kit-menu__check kit-menu__chevron" size={16} strokeWidth={1.75} aria-hidden />
      </button>
      <div className="kit-menu kit-menu--side" data-menu-preview="" {...popupProps}>
        {mounted && models.length > 5 && <label className="kit-menu__search-row">
          <Search size={16} aria-hidden />
          <input type="search" className="kit-menu__search" value={query} aria-label={t('Search models')} placeholder={t('Search models')} onChange={event => setQuery(event.target.value)} onKeyDown={event => {
            if (event.key === 'ArrowDown') { event.preventDefault(); popupProps.ref.current?.querySelector<HTMLButtonElement>('.kit-menu__row button')?.focus(); }
          }} />
        </label>}
        <div className="kit-menu__list kit-menu__list--side">{renderRows(filtered)}{mounted && !filtered.length && <p className="kit-menu__empty">{t('No matching models')}</p>}</div>
      </div>
    </>
  );
}

function ProviderOptions({options, onChoose}: {options: readonly import('../context-meter.ts').ProviderOption[]; onChoose(id: string, value: string): Promise<void>}) {
  const [pending, setPending] = useState<string>();
  const [search, setSearch] = useState('');
  const searchable = options.length > 8 || options.some(option => option.choices.length > 30);
  const query = searchable ? search.trim().toLocaleLowerCase() : '';
  return <div className="kit-menu__provider-options" role="group" aria-label={t('Provider options')}>
    {searchable && <input type="search" value={search} aria-label={t('Provider options')} placeholder={t('Search')}
      onChange={event => setSearch(event.target.value)} />}
    {options.map(option => {
      const filter = query && !option.label.toLocaleLowerCase().includes(query);
      const matches = (text: string) => text.toLocaleLowerCase().includes(query);
      const choices = filter ? option.choices.filter(choice => matches(choice.label) || matches(choice.value)) : option.choices;
      if (!choices.length) return null;
      const current = option.choices.find(choice => choice.value === option.value);
      const labels = new Set<string>(), duplicate = new Set<string>();
      for (const choice of option.choices) {
        if (labels.has(choice.label)) duplicate.add(choice.label);
        labels.add(choice.label);
      }
      return <label key={option.id}>
      <span>{option.label}</span>
      <select value={option.unconfirmed ? '' : option.value} aria-busy={pending === option.id} disabled={pending !== undefined} onChange={event => {
        setPending(option.id);
        void onChoose(option.id, event.target.value).finally(() => setPending(undefined));
      }}>
        {option.unconfirmed && <option value="" disabled>{t('Unknown')}</option>}
        {current && !choices.includes(current) && <option value={current.value}>{duplicate.has(current.label) ? `${current.label} · ${current.value}` : current.label}</option>}
        {choices.map(choice => <option key={choice.value} value={choice.value}>{duplicate.has(choice.label) ? `${choice.label} · ${choice.value}` : choice.label}</option>)}
      </select>
    </label>;
    })}
  </div>;
}

function ModelSettingsItem({onSettings}: {onSettings(): void}) {
  const close = useMenuClose();
  return (
    <>
      <hr className="kit-menu__separator" />
      <button type="button" className="kit-menu__item kit-menu__item--small" data-menu-key="s" aria-keyshortcuts="s" onClick={() => (close(), onSettings())}>
        {t('Settings')}
        <MenuShortcut shortcutKey="s" />
        <ArrowUpRight className="kit-menu__check kit-menu__chevron" size={16} strokeWidth={1.75} aria-hidden />
      </button>
    </>
  );
}

function OtherChoiceRow({choice}: {choice: OtherModelChoice}) {
  const close = useMenuClose();
  return (
    <>
      <button type="button" role="menuitemradio" aria-checked={choice.isChosen} className="kit-menu__item kit-menu__item--small" onClick={() => (choice.onChoose(), close())}>
        {choice.mark}
        <span>
          {choice.label}
          {choice.hint ? <span className="kit-menu__hint">{choice.hint}</span> : null}
        </span>
        {choice.isChosen ? <Check className="kit-menu__check" size={16} strokeWidth={1.75} aria-hidden /> : null}
      </button>
      <hr className="kit-menu__separator" />
    </>
  );
}

const EFFORT_KEYS: Readonly<Record<string, string>> = {off: 'o', minimal: 'i', low: 'l', medium: 'm', high: 'h', xhigh: 'x', max: 'a', ultra: 'u'};

/** The levels the model takes, one chosen, and its fast mode when it has one. A level closes the menu; fast mode does not. */
function EffortChoices({available, current, onChoose, onRuntimeOptions}: {available: readonly AvailableModel[] | undefined; current: ModelChoice; onChoose(model: ModelChoice): void; onRuntimeOptions?: ((patch: RuntimeOptions) => void) | undefined}) {
  const close = useMenuClose();
  // An OpenAI API model's fast mode is its Priority tier: the switch keeps the chat's service tier with it.
  const tiers = serviceTiersOf(modelOf(available, current), current.provider);
  const {shown, selected, hasFastMode} = effortOf(available, current);
  const fast = fastModeState(modelOf(available, current));
  const fastHint =
    fast.status === 'off'
      ? t('Fast mode is unavailable for this model right now.')
      : fast.status === 'cooldown'
        ? fast.retryAt
          ? t('Fast mode is cooling down. Available again at {1}.', fast.retryAt.toLocaleTimeString([], {hour: 'numeric', minute: '2-digit'}))
          : t('Fast mode is cooling down. Try again in a little while.')
        : t('Faster replies with higher provider usage.');
  return (
    <>
      {shown.length ? (
        <div role="group" aria-label={t('Reasoning')}>
          {shown.map(each => {
            const shortcut = EFFORT_KEYS[each];
            return (
              <button key={each} type="button" role="menuitemradio" aria-checked={each === selected} className="kit-menu__item kit-menu__item--small" {...menuShortcutAttrs(shortcut)} onClick={() => (onChoose({...current, thinkingLevel: each}), close())}>
                {THINKING_WORDS[each] ?? each}
                {each === selected ? <Check className="kit-menu__check" size={16} strokeWidth={1.75} aria-hidden /> : null}
                <MenuShortcut shortcutKey={shortcut} />
              </button>
            );
          })}
        </div>
      ) : null}
      {hasFastMode ? (
        <>
          {shown.length ? <hr className="kit-menu__separator" /> : null}
          <label className="kit-menu__item kit-menu__item--small" title={fastHint} data-disabled={(fast.status !== 'free' && !current.fastMode) || undefined} data-menu-key="f" aria-keyshortcuts="f">
            <Zap size={16} strokeWidth={1.75} aria-hidden />
            <span className="kit-menu__name">{t('Fast mode')}</span>
            <input type="checkbox" role="switch" className="kit-switch" aria-keyshortcuts="f" checked={current.fastMode} disabled={fast.status !== 'free' && !current.fastMode} onChange={event => {
              onChoose({...current, fastMode: event.target.checked});
              if (tiers.length && onRuntimeOptions) onRuntimeOptions({serviceTier: event.target.checked ? 'priority' : 'auto'});
            }} />
            <MenuShortcut shortcutKey="f" />
          </label>
        </>
      ) : null}
    </>
  );
}

/** The model's effort: a row naming the level, its levels and fast mode beside it, or in a pane where the menu uses panes. */
function EffortRow({available, current, onChoose, onRuntimeOptions, onOpenPane}: {available: readonly AvailableModel[] | undefined; current: ModelChoice; onChoose(model: ModelChoice): void; onRuntimeOptions?: ((patch: RuntimeOptions) => void) | undefined; onOpenPane: (() => void) | undefined}) {
  const {triggerProps, popupProps, mounted} = useMenuFlyout(EFFORT_WIDTH, 320, {onOpenPane, focus: '[aria-checked="true"]'});
  const {shown, selected, isFast} = effortOf(available, current);
  return (
    <>
      <hr className="kit-menu__separator" />
      <button type="button" className="kit-menu__item kit-menu__item--small kit-menu__effort" data-menu-key="e" aria-keyshortcuts="e" {...triggerProps}>
        <Gauge size={16} strokeWidth={1.75} aria-hidden />
        <span>{t('Effort')}</span>
        <span className="kit-menu__value">
          {isFast ? <Zap size={14} strokeWidth={1.75} role="img" aria-label={t('Fast mode')} /> : null}
          {shown.length ? (THINKING_WORDS[selected] ?? selected) : null}
        </span>
        <MenuShortcut shortcutKey="e" />
        <ChevronRight className="kit-menu__chevron" size={16} strokeWidth={1.75} aria-hidden />
      </button>
      {onOpenPane ? null : (
        <div className="kit-menu kit-menu--side kit-menu--effort" {...popupProps}>
          {mounted ? <EffortChoices available={available} current={current} onChoose={onChoose} onRuntimeOptions={onRuntimeOptions} /> : null}
        </div>
      )}
    </>
  );
}

const CLI_PROVIDERS = new Set(['claude-code', 'openai-codex', 'local-agent-cli']);
/** A coding tool's CLI drives its own model: Aux sends it no provider parameters. */
export const isCliProvider = (provider: string) => provider.endsWith('-cli') || CLI_PROVIDERS.has(provider) || isNamedCodexConnection(provider);
const ALL_TIERS: readonly ServiceTier[] = ['auto', 'default', 'priority', 'flex'];
/** The service tiers a model takes: those it lists, or all of OpenAI's for an OpenAI API model. */
export const serviceTiersOf = (model: AvailableModel | undefined, provider: string): readonly ServiceTier[] =>
  isCliProvider(provider) ? [] : model?.availableServiceTiers?.length ? model.availableServiceTiers : provider === 'openai' ? ALL_TIERS : [];

const TIER_WORDS: Readonly<Record<ServiceTier, () => string>> = {auto: () => t('Auto'), default: () => t('Default'), priority: () => t('Priority (Fast)'), flex: () => t('Flex')};
const SUMMARY_WORDS: Readonly<Record<NonNullable<RuntimeOptions['reasoningSummary']>, () => string>> = {auto: () => t('Auto'), concise: () => t('Concise'), detailed: () => t('Detailed'), off: () => t('Off')};
const formatTemperature = (value: number) => value.toFixed(1);

/** What the Parameters row says when any option is set: nothing while every option is the model's default. Auto is the
 * API's own tier, so it is not named. */
export function parametersSummary(options: RuntimeOptions | undefined): string {
  if (!options) return '';
  return [
    options.serviceTier && options.serviceTier !== 'auto' ? (options.serviceTier === 'priority' ? t('Priority') : TIER_WORDS[options.serviceTier]()) : undefined,
    typeof options.temperature === 'number' ? t('T {1}', formatTemperature(options.temperature)) : undefined,
    options.reasoningSummary ? t('Summary {1}', SUMMARY_WORDS[options.reasoningSummary]().toLocaleLowerCase()) : undefined,
    typeof options.webSearch === 'boolean' ? (options.webSearch ? t('Web on') : t('Web off')) : undefined,
  ].filter(Boolean).join(' · ');
}

/** A select whose empty value is the model's default (null). */
function DefaultableSelect<Value extends string>({label, value, choices, onChange}: {label: string; value: Value | null | undefined; choices: readonly {value: Value; label: string}[]; onChange(value: Value | null): void}) {
  return (
    <label>
      <span>{label}</span>
      <select className="kit-select kit-select--sm" value={value ?? ''} onChange={event => onChange((event.target.value || null) as Value | null)}>
        <option value="">{t('Model default')}</option>
        {choices.map(choice => <option key={choice.value} value={choice.value}>{choice.label}</option>)}
      </select>
    </label>
  );
}

/** Temperature: a slider from 0 to 2 that saves when it is let go, and Default to give it back to the model. */
function TemperatureField({value, onChange}: {value: number | null | undefined; onChange(value: number | null): void}) {
  const [draft, setDraft] = useState<number | undefined>(undefined);
  const shown = draft ?? value ?? 1;
  const commit = () => {
    if (draft !== undefined && draft !== value) onChange(draft);
    setDraft(undefined);
  };
  return (
    <div className="kit-menu__temperature">
      <span className="kit-menu__temperature-head">
        <span>{t('Temperature')}</span>
        <span className="kit-menu__temperature-value">{typeof value === 'number' || draft !== undefined ? formatTemperature(shown) : t('Model default')}</span>
        {typeof value === 'number' ? (
          <button type="button" className="kit-button kit-button--ghost kit-button--xs" onClick={() => (setDraft(undefined), onChange(null))}>{t('Default')}</button>
        ) : null}
      </span>
      <input type="range" min={0} max={2} step={0.1} value={shown} aria-label={t('Temperature')} aria-valuetext={formatTemperature(shown)} style={{'--aux-temperature': `${shown * 50}%`} as CSSProperties}
        onChange={event => setDraft(Number(event.target.value))} onPointerUp={commit} onKeyUp={commit} onBlur={commit} />
    </div>
  );
}

/** The provider parameters an API model takes: service tier, temperature, reasoning summary and web search. */
function ParameterChoices({model, provider, options, onChange}: {model: AvailableModel | undefined; provider: string; options: RuntimeOptions | undefined; onChange(patch: RuntimeOptions): void}) {
  const tiers = serviceTiersOf(model, provider);
  const thinks = (model?.availableThinkingLevels?.length ?? 0) > 0;
  return (
    <div className="kit-menu__parameters" role="group" aria-label={t('Parameters')}>
      {tiers.length ? <DefaultableSelect label={t('Service tier')} value={options?.serviceTier} choices={tiers.map(tier => ({value: tier, label: TIER_WORDS[tier]()}))} onChange={serviceTier => onChange({serviceTier})} /> : null}
      <TemperatureField value={options?.temperature} onChange={temperature => onChange({temperature})} />
      {thinks ? <DefaultableSelect label={t('Reasoning summary')} value={options?.reasoningSummary} choices={(['auto', 'concise', 'detailed', 'off'] as const).map(each => ({value: each, label: SUMMARY_WORDS[each]()}))} onChange={reasoningSummary => onChange({reasoningSummary})} /> : null}
      <DefaultableSelect label={t('Web search')} value={typeof options?.webSearch === 'boolean' ? (options.webSearch ? 'on' : 'off') : null} choices={[{value: 'on', label: t('On')}, {value: 'off', label: t('Off')}]} onChange={search => onChange({webSearch: search === null ? null : search === 'on'})} />
    </div>
  );
}

/** The model's parameters: a row naming what is set, its controls beside it, or in a pane where the menu uses panes. */
function ParametersRow({model, provider, options, onChange, onOpenPane}: {model: AvailableModel | undefined; provider: string; options: RuntimeOptions | undefined; onChange(patch: RuntimeOptions): void; onOpenPane: (() => void) | undefined}) {
  const {triggerProps, popupProps, mounted} = useMenuFlyout(PARAMETERS_WIDTH, 360, {onOpenPane, focus: '.kit-menu__parameters :is(select, input)'});
  const summary = parametersSummary(options);
  return (
    <>
      <button type="button" className="kit-menu__item kit-menu__item--small kit-menu__effort kit-menu__parameters-row" data-menu-key="p" aria-keyshortcuts="p" title={summary || undefined} {...triggerProps}>
        <SlidersHorizontal size={16} strokeWidth={1.75} aria-hidden />
        <span>{t('Parameters')}</span>
        <span className="kit-menu__value">{summary}</span>
        <MenuShortcut shortcutKey="p" />
        <ChevronRight className="kit-menu__chevron" size={16} strokeWidth={1.75} aria-hidden />
      </button>
      {onOpenPane ? null : (
        <div className="kit-menu kit-menu--side kit-menu--parameters" {...popupProps}>
          {mounted ? <ParameterChoices model={model} provider={provider} options={options} onChange={onChange} /> : null}
        </div>
      )}
    </>
  );
}

/** Body of ModelMenu: mounted only while the menu is open so model grouping, search state, and preferences stay off closed renders. */
export function ModelMenuBody({available, current, needsImages, compare, providerSettings, providerOptions, onProviderOption, onChoose, onEffort, onSettings, other, isNarrow, runtimeOptions, onRuntimeOptions}: {
  available: readonly AvailableModel[] | undefined; current: ModelChoice | undefined; needsImages: boolean; compare?: CompareChoice | undefined;
  providerSettings?: readonly ProviderSetting[] | undefined; providerOptions?: readonly import('../context-meter.ts').ProviderOption[] | undefined;
  onProviderOption?: ((id: string, value: string) => Promise<void>) | undefined; onChoose(model: ModelChoice): void; onEffort?: ((model: ModelChoice) => void) | undefined;
  onSettings?: (() => void) | undefined; other?: OtherModelChoice | undefined; isNarrow: boolean;
  runtimeOptions?: RuntimeOptions | undefined; onRuntimeOptions?: ((patch: RuntimeOptions) => void) | undefined;
}) {
  const surface = useContext(MenuSurfaceContext);
  const [search, setSearch] = useState('');
  const [providerPane, setProviderPane] = useState<string>();
  const [isEffortPane, setEffortPane] = useState(false);
  const [isParametersPane, setParametersPane] = useState(false);
  const [paneSearch, setPaneSearch] = useState('');
  const openPane = (id: string | undefined) => { setPaneSearch(''); setProviderPane(id); };
  const modelList = useRef<HTMLDivElement>(null);
  const previousPane = useRef<string | undefined>(undefined);
  const usesPanes = isNarrow || surface !== undefined;
  const [effortFits, setEffortFits] = useState(true);
  useLayoutEffect(() => {
    const menu = modelList.current?.closest<HTMLElement>('.kit-menu--model');
    if (!menu || usesPanes) return;
    // A wide viewport can still leave too little room on either side of
    // the trigger. Use the unscaled menu bounds even during its opening.
    const viewport = menu.ownerDocument.documentElement;
    const observer = new window.ResizeObserver(() => {
      const room = Math.max(menu.offsetLeft, viewport.clientWidth - menu.offsetLeft - menu.offsetWidth);
      setEffortFits(room >= EFFORT_WIDTH + 4 + 8); // pane gap and viewport inset
    });
    observer.observe(menu);
    observer.observe(viewport);
    return () => observer.disconnect();
  }, [usesPanes]);
  useLayoutEffect(() => {
    if (!usesPanes) return;
    const list = modelList.current;
    if (providerPane) list?.querySelector<HTMLElement>('[aria-current="true"], .kit-menu__item')?.focus();
    else if (previousPane.current) list?.querySelector<HTMLElement>(`[data-provider="${CSS.escape(previousPane.current)}"]`)?.focus();
    previousPane.current = providerPane;
  }, [providerPane, usesPanes]);
  const [preferences, setPreferences] = useModelPreferences();
  const [showsHidden, setShowsHidden] = useState(false);
  const [active, setActive] = useState(0);
  const chosenModels = compare?.chosen;
  const offered = offeredModels(available ?? [], needsImages, current);
  const groups = modelGroups(offered, search, current, preferences, showsHidden, chosenModels);
  const providers = groups.filter(group => group.providerId !== undefined);
  const isNested = !search.trim() && providers.length > 1;
  const pane = usesPanes && isNested ? providers.find(group => group.providerId === providerPane) : undefined;
  const paneRows = pane?.rows.filter(row => matchesModel(paneSearch, row.name, row.modelId));
  const choose = (row: ModelRow) => onChoose(chosenModel(available ?? [], current, row.providerId, row.modelId));
  const startCompare = (also?: ModelRow) => current && compare?.onChange(also ? toggledCompare([current], chosenModel(available ?? [], current, also.providerId, also.modelId)) : [current]);
  const toggleCompared = (row: ModelRow) => (chosenModels ? compare!.onChange(toggledCompare(chosenModels, chosenModel(available ?? [], current, row.providerId, row.modelId))) : startCompare(row));
  const comparing = chosenModels ? {isFull: chosenModels.length >= MAX_COMPARED} : undefined;
  const rows = (list: readonly ModelRow[], isUnderFavorites = false) => list.map(row => <ModelRowButtons key={row.key} row={row} isUnderFavorites={isUnderFavorites} preferences={preferences} comparing={comparing} onChoose={choose} onCompare={compare && current ? toggleCompared : undefined} onPreferences={setPreferences} />);
  const isComparing = (chosenModels?.length ?? 0) > 1;
  const effort = isComparing ? undefined : effortOf(available, current);
  const hasParameters = !isComparing && current !== undefined && onRuntimeOptions !== undefined && !isCliProvider(current.provider);
  return (
    <>
      {isEffortPane && effort?.has && current ? (
        <>
          <button type="button" className="kit-menu__item kit-menu__item--small" data-menu-key="b" aria-keyshortcuts="b" onClick={() => setEffortPane(false)}>
            <ChevronLeft size={16} aria-hidden /><span>{t('Effort')}</span>
            <MenuShortcut shortcutKey="b" />
          </button>
          <EffortChoices available={available} current={{...current, thinkingLevel: effort.selected}} onChoose={onEffort ?? onChoose} onRuntimeOptions={onRuntimeOptions} />
        </>
      ) : isParametersPane && hasParameters ? (
        <>
          <button type="button" className="kit-menu__item kit-menu__item--small" data-menu-key="b" aria-keyshortcuts="b" onClick={() => setParametersPane(false)}>
            <ChevronLeft size={16} aria-hidden /><span>{t('Parameters')}</span>
            <MenuShortcut shortcutKey="b" />
          </button>
          <ParameterChoices model={modelOf(available, current)} provider={current.provider} options={runtimeOptions} onChange={onRuntimeOptions} />
        </>
      ) : <>
      {other && !pane && !search.trim() ? <OtherChoiceRow choice={other} /> : null}
      {pane && <button type="button" className="kit-menu__item kit-menu__item--small" aria-label={t('All providers')} title={t('All providers')} data-menu-key="b" aria-keyshortcuts="b" onClick={() => openPane(undefined)}>
        <ChevronLeft size={16} aria-hidden /><ProviderLogo provider={pane.providerId!} size={20} /><span>{pane.title}</span>
        <MenuShortcut shortcutKey="b" />
      </button>}
      {(!pane || pane.rows.length > 5) && (<label className="kit-menu__search-row">
        <Search size={16} strokeWidth={1.75} aria-hidden />
        <input
          className="kit-menu__search"
          type="search"
          placeholder={t('Search models')}
          aria-label={t('Search models')}
          value={pane ? paneSearch : search}
          onChange={event => { if (pane) setPaneSearch(event.target.value); else { setSearch(event.target.value); setActive(0); } }}
          onKeyDown={event => {
            if (event.nativeEvent.isComposing) return;
            if ((pane || !isNested) && (event.key === 'ArrowDown' || event.key === 'Enter')) {
              event.preventDefault();
              const first = modelList.current?.querySelector<HTMLButtonElement>('.kit-menu__row button');
              if (event.key === 'Enter') first?.click(); else first?.focus();
              return;
            }
            if (!isNested || !['ArrowDown', 'ArrowUp', 'Enter'].includes(event.key)) return;
            event.preventDefault();
            const providerRows = event.currentTarget.closest('.kit-menu')?.querySelectorAll<HTMLButtonElement>(':scope .kit-menu__list > .kit-menu__provider') ?? [];
            if (event.key === 'Enter') return void providerRows[active]?.click();
            setActive(((event.key === 'ArrowDown' ? active + 1 : Math.max(active, 0) - 1) + providerRows.length) % Math.max(providerRows.length, 1));
          }}
        />
      </label>)}
      {!pane && !search.trim() && providerSettings?.filter(setting => ['different', 'unavailable', 'rejected'].includes(setting.status)).map(setting =>
        <div key={setting.id} className="kit-menu__empty" role="status">
          {setting.id === 'thought_level' ? t('Thinking') : setting.id} · {setting.requested} → {setting.confirmed ?? t('Unknown')}
        </div>)}
      {!pane && !search.trim() && providerOptions?.length && onProviderOption ? <ProviderOptions options={providerOptions} onChoose={onProviderOption} /> : null}
      <div ref={modelList} className="kit-menu__list" onKeyDown={event => {
        if (usesPanes && providerPane && event.key === (isElementRtl(event.currentTarget) ? 'ArrowRight' : 'ArrowLeft')) { event.preventDefault(); openPane(undefined); }
      }}>
        {available === undefined ? <p className="kit-menu__empty">{t('Loading…')}</p> : null}
        {available && !groups.length ? <p className="kit-menu__empty">{search ? t('No matching models') : t('No models are available')}</p> : null}
        {paneRows && !paneRows.length && <p className="kit-menu__empty">{t('No matching models')}</p>}
        {pane && paneRows ? <div role="group" aria-label={pane.title}>{rows(paneRows)}</div> : groups.map(group =>
          isNested && group.providerId !== undefined && usesPanes && !pane ? (
            <button key={group.providerId} type="button" data-provider={group.providerId} data-active={providers.indexOf(group) === active || undefined} className="kit-menu__item kit-menu__item--small kit-menu__provider" onClick={() => openPane(group.providerId)} onKeyDown={event => {
              if (event.key === (isElementRtl(event.currentTarget) ? 'ArrowLeft' : 'ArrowRight')) { event.preventDefault(); openPane(group.providerId); }
            }}>
              <ProviderLogo provider={group.providerId} size={20} /><span>{group.title}</span><ChevronRight className="kit-menu__check" size={14} aria-hidden />
            </button>
          ) : isNested && group.providerId !== undefined && !usesPanes ? (
            <ProviderRow key={group.title} providerId={group.providerId} title={group.title} isActive={providers.indexOf(group) === active} onActive={() => setActive(providers.indexOf(group))} models={group.rows} renderRows={rows} />
          ) : (
            <div key={group.title} role="group" aria-label={group.title} onPointerEnter={isNested ? () => setActive(-1) : undefined}>
              <div className="kit-menu__label kit-menu__label--provider">
                {group.providerId === undefined ? null : <ProviderLogo provider={group.providerId} size={16} />}
                {group.title}
              </div>
              {rows(group.rows, group.providerId === undefined)}
            </div>
          ),
        )}
      </div>
      {hasHiddenModels(offered, preferences) ? (
        <button type="button" role="menuitemcheckbox" aria-checked={showsHidden} className="kit-menu__item kit-menu__item--small" data-menu-key="h" aria-keyshortcuts="h" onClick={() => setShowsHidden(!showsHidden)}>
          {t('Show hidden models')}
          {showsHidden ? <Check className="kit-menu__check" size={16} strokeWidth={1.75} aria-hidden /> : null}
          <MenuShortcut shortcutKey="h" />
        </button>
      ) : null}
      {effort?.has && current && !pane && !search.trim() ? <EffortRow available={available} current={{...current, thinkingLevel: effort.selected}} onChoose={onEffort ?? onChoose} onRuntimeOptions={onRuntimeOptions} onOpenPane={usesPanes || !effortFits ? () => setEffortPane(true) : undefined} /> : null}
      {hasParameters && !pane && !search.trim() ? (
        <>
          {effort?.has ? null : <hr className="kit-menu__separator" />}
          <ParametersRow model={modelOf(available, current)} provider={current.provider} options={runtimeOptions} onChange={onRuntimeOptions} onOpenPane={usesPanes ? () => setParametersPane(true) : undefined} />
        </>
      ) : null}
      </>}
      {compare && current ? (
        <>
          <hr className="kit-menu__separator" />
          <button type="button" role="menuitemcheckbox" aria-checked={chosenModels !== undefined} className="kit-menu__item kit-menu__item--small" title={t('Send one message to several models and see their answers side by side. Shift-click a model to add it.')} data-menu-key="c" aria-keyshortcuts="c" onClick={() => (chosenModels ? compare.onChange(undefined) : startCompare())}>
            <Columns2 size={16} strokeWidth={1.75} aria-hidden />
            <span>
              {t('Compare models')}
              {chosenModels && compare.note ? <span className="kit-menu__hint">{compare.note}</span> : null}
            </span>
            {chosenModels ? <Check className="kit-menu__check" size={16} strokeWidth={1.75} aria-hidden /> : null}
            <MenuShortcut shortcutKey="c" />
          </button>
        </>
      ) : null}
      {onSettings ? <ModelSettingsItem onSettings={onSettings} /> : null}
    </>
  );
}

function TabRows({tabs, back}: {tabs: NonNullable<AttachChoices['tabs']>; back(): void}) {
  const close = useMenuClose();
  const [rows, setRows] = useState<Awaited<ReturnType<typeof tabs.list>>>();
  const [failure, setFailure] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let live = true;
    void tabs.list().then(items => { if (live) setRows(items); },
      () => { if (live) setFailure(t('Couldn’t read open tabs.')); });
    return () => { live = false; };
  }, []);
  const choose = async (id: string) => {
    setBusy(true);
    try {
      await tabs.choose(id);
      close();
    } catch {
      setFailure(t('This tab changed. Reopen the menu and try again.'));
      setBusy(false);
    }
  };
  return <>
    <button type="button" className="kit-menu__item" onClick={back}><ChevronLeft size={16} aria-hidden />{t('Open Tabs')}</button>
    <hr className="kit-menu__separator" />
    {failure || !rows?.length ? <div role="status" className="kit-menu__item">{failure || (rows ? t('No open web pages') : t('Loading…'))}</div> : null}
    {rows?.map(row => <button key={row.id} type="button" className="kit-menu__item" disabled={busy} onClick={() => void choose(row.id)} title={row.url}>
      <Columns2 size={16} aria-hidden /><span className="kit-menu__name">{row.name}</span>
    </button>)}
  </>;
}

export function PlusRows({choices, isStreaming, project, working, workIn, isAskedForProject, onFiles, onFolder}: {choices: AttachChoices; isStreaming: boolean; project?: ProjectChooser | undefined; working?: WorkingIn | undefined;
  workIn?: ((path: string) => void) | undefined; isAskedForProject: {current: boolean}; onFiles(close: () => void): void; onFolder(path: string): void}) {
  const close = useMenuClose();
  // The Projects are a pane of their own in the menu, with a way back; the page's request opens the menu there.
  const [showsTabs, setShowsTabs] = useState(false);
  const [showsMcp, setShowsMcp] = useState(false);
  const [showsProjects, setShowsProjects] = useState(() => {
    const isAsked = isAskedForProject.current;
    isAskedForProject.current = false;
    return isAsked && project !== undefined;
  });
  const inWindow = useContext(MenuSurfaceContext) !== undefined;
  const [failure, setFailure] = useState('');
  const {incognito, pickFolder, recordClip, prompts, mcp} = choices;
  // The folder picker, for Attach folder or Work in folder: cancelled, it just closes; unavailable or failing, the menu says so.
  const pick = async (chosen: (path: string) => void) => {
    setFailure('');
    try {
      const reply = await pickFolder!();
      if (reply.status === 'cancelled') return close();
      if (reply.status === 'unavailable' || !reply.path) return setFailure(t('Folder picker is not available on this device.'));
      chosen(reply.path);
      close();
    } catch {
      setFailure(t('There was an error opening the folder picker.'));
    }
  };
  if (choices.tabs && showsTabs) return <TabRows tabs={choices.tabs} back={() => setShowsTabs(false)} />;
  if (project && showsProjects)
    return (
      <>
        <button type="button" className="kit-menu__item" data-menu-key="b" aria-keyshortcuts="b" onClick={() => setShowsProjects(false)}>
          <ChevronLeft size={16} strokeWidth={1.75} aria-hidden />
          {t('Project')}
          <MenuShortcut shortcutKey="b" />
        </button>
        <hr className="kit-menu__separator" />
        {project.picker ? <ProjectPickerRows projects={project.projects} current={project.current} picker={project.picker} onChoose={project.onChoose} /> : <ProjectRows projects={project.projects} current={project.current} onChoose={project.onChoose} />}
      </>
    );
  // ── Per-chat MCP servers: begin ──
  if (mcp && showsMcp)
    return (
      <>
        <button type="button" className="kit-menu__item" data-menu-key="b" aria-keyshortcuts="b" onClick={() => setShowsMcp(false)}>
          <ChevronLeft size={16} strokeWidth={1.75} aria-hidden />
          {t('MCP servers')}
          <MenuShortcut shortcutKey="b" />
        </button>
        <hr className="kit-menu__separator" />
        {mcp.servers.map(server => {
          // The same server set up in the chat's CLI too: said quietly, and it stays the person's to switch.
          const twins = server.duplicateInCli ? (mcp.duplicates ?? []).filter(each => each.name === server.name) : [];
          const labels = [...new Set([...(server.cliSources ?? []).map(each => each.label), ...twins.map(each => each.label)])];
          const where = [...(server.cliSources ?? []).map(each => `${each.label}: ${each.configPath}`), ...twins.map(each => `${each.label}: ${each.configPath}`)];
          return (
          <label key={server.name} className="kit-menu__item" data-disabled={mcp.isSaving || undefined}>
            <Plug size={16} strokeWidth={1.75} aria-hidden />
            <span className="kit-menu__name" title={server.name}>{server.name}</span>
            {server.duplicateInCli ? (
              <span className="composer-mcp-twin" title={t('Also configured in {1}', [...new Set(where)].join('\n'))}>
                <AlertTriangle size={13} strokeWidth={1.75} aria-hidden />
                <span>{t('Also in {1}', labels.join(', ') || t('the CLI'))}</span>
              </span>
            ) : null}
            <input type="checkbox" role="switch" className="kit-switch" checked={server.on} disabled={mcp.isSaving} onChange={event => mcp.onChange(server.name, event.target.checked)} />
          </label>
          );
        })}
        {mcp.isOwn ? (
          <>
            <hr className="kit-menu__separator" />
            <button type="button" className="kit-menu__item" disabled={mcp.isSaving} data-menu-key="r" aria-keyshortcuts="r" onClick={mcp.onFollow}>
              <RotateCcw size={16} strokeWidth={1.75} aria-hidden />
              {mcp.inProject ? t('Use the Project’s servers') : t('Turn all servers on')}
              <MenuShortcut shortcutKey="r" />
            </button>
          </>
        ) : null}
        {mcp.error ? <p className="kit-menu__empty" role="alert">{mcp.error}</p> : null}
        {mcp.duplicates?.length ? <p className="kit-menu__empty composer-mcp-twins">{t('Servers marked are also set up in the CLI, which loads them itself. Switch them off here to keep one copy.')}</p> : null}
      </>
    );
  const servingCount = mcp ? t('{1} of {2}', mcp.servers.filter(server => server.on).length, mcp.servers.length) : '';
  // ── Per-chat MCP servers: end ──
  const chosenName = project?.projects.find(each => each.id === project.current)?.name ?? working?.name;
  const upload = choices.words?.upload ?? t('Upload photos, videos & files');
  // Work in folder: the new chat works in the folder picked, in the Project that holds it (made without asking if none does).
  const workInRow = workIn && pickFolder ? (
    <button type="button" className="kit-menu__item" title={working?.path ?? t('Choose the folder this chat works in')} data-menu-key="w" aria-keyshortcuts="w" onClick={() => void pick(workIn)}>
      <FolderInput size={16} strokeWidth={1.75} aria-hidden />
      <span className="kit-menu__name">{t('Work in folder…')}</span>
      {working?.folder ? <span className="kit-menu__count kit-menu__count--path"><bdi>{working.folder}</bdi></span> : null}
      <MenuShortcut shortcutKey="w" />
    </button>
  ) : null;
  return (
    <>
      {mcp ? (
        <>
          <button type="button" className="kit-menu__item" data-menu-key="m" aria-keyshortcuts="m" onClick={() => setShowsMcp(true)}>
            <Plug size={16} strokeWidth={1.75} aria-hidden />
            <span className="kit-menu__name">{t('MCP servers')}</span>
            <span className="kit-menu__count">{servingCount}</span>
            <MenuShortcut shortcutKey="m" />
            <ChevronRight className="kit-menu__check" size={14} strokeWidth={1.75} aria-hidden />
          </button>
          {/* MCP servers, Project and Work in folder are one section: what this chat works with. */}
          {project || workInRow || inWindow ? null : <hr className="kit-menu__separator" />}
        </>
      ) : null}
      {project || workInRow ? (
        <>
          {project ? (
            <button type="button" className="kit-menu__item" data-menu-key="p" aria-keyshortcuts="p" onClick={() => setShowsProjects(true)}>
              <Layers size={16} strokeWidth={1.75} aria-hidden />
              <span className="kit-menu__name">{t('Project')}</span>
              <span className="kit-menu__count" title={chosenName}>{chosenName ?? t('None')}</span>
              <MenuShortcut shortcutKey="p" />
              <ChevronRight className="kit-menu__check" size={14} strokeWidth={1.75} aria-hidden />
            </button>
          ) : null}
          {workInRow}
          {inWindow ? null : <hr className="kit-menu__separator" />}
        </>
      ) : null}
      {incognito ? (
        <>
          <label className="kit-menu__item" title={choices.words?.incognitoHint ?? t('Incognito keeps saved memory and browsing history out of this task.\nThe session expires in 30 days.')} data-disabled={!incognito.canChange || isStreaming} data-menu-key="i" aria-keyshortcuts="i">
            <Ghost size={16} strokeWidth={1.75} aria-hidden />
            <span className="kit-menu__name" title={t('Incognito mode')}>{t('Incognito mode')}</span>
            <input type="checkbox" role="switch" className="kit-switch" aria-keyshortcuts="i" checked={incognito.isOn} disabled={!incognito.canChange || isStreaming} onChange={event => incognito.onChange(event.target.checked)} />
            <MenuShortcut shortcutKey="i" />
          </label>
          {inWindow ? null : <hr className="kit-menu__separator" />}
        </>
      ) : null}
      {choices.tabs ? <button type="button" className="kit-menu__item" onClick={() => setShowsTabs(true)}>
        <Columns2 size={16} strokeWidth={1.75} aria-hidden />{t('Add open tab')}<ChevronRight size={14} aria-hidden />
      </button> : null}
      <button type="button" className="kit-menu__item" data-menu-key="u" aria-keyshortcuts="u" onClick={() => onFiles(close)}>
        <Paperclip size={16} strokeWidth={1.75} aria-hidden />
        <span className="kit-menu__name" title={upload}>{upload}</span>
        <MenuShortcut shortcutKey="u" />
      </button>
      {pickFolder ? (
        <button type="button" className="kit-menu__item" data-menu-key="f" aria-keyshortcuts="f" onClick={() => void pick(onFolder)}>
          <FolderOpen size={16} strokeWidth={1.75} aria-hidden />
          <span className="kit-menu__name" title={t('Attach folder')}>{t('Attach folder')}</span>
          <MenuShortcut shortcutKey="f" />
        </button>
      ) : null}
      {choices.selectScreen && <button type="button" className="kit-menu__item" onClick={() => { close(); choices.selectScreen?.(); }}>
        <Scan size={16} strokeWidth={1.75} aria-hidden />
        <span className="kit-menu__name" title={t('Add selection to message')}>{t('Add selection to message')}</span>
      </button>}
      {recordClip ? (
        <button type="button" className="kit-menu__item" data-menu-key="r" aria-keyshortcuts="r" onClick={() => { close(); recordClip(); }}>
          <Video size={16} strokeWidth={1.75} aria-hidden />
          <span className="kit-menu__name" title={t('Record clip')}>{t('Record clip')}</span>
          <MenuShortcut shortcutKey="r" />
        </button>
      ) : null}
      {prompts ? (
        <>
          {inWindow ? null : <hr className="kit-menu__separator" />}
          {prompts.save ? <button type="button" className="kit-menu__item" data-menu-key="s" aria-keyshortcuts="s" onClick={() => { close(); prompts.save?.(); }}>
            <Archive size={16} strokeWidth={1.75} aria-hidden />
            <span className="kit-menu__name" title={t('Save prompt for later')}>{t('Save prompt for later')}</span>
            <MenuShortcut shortcutKey="s" />
          </button> : null}
          <button type="button" className="kit-menu__item" data-menu-key="v" aria-keyshortcuts="v" onClick={() => { close(); prompts.show(); }}>
            <ClipboardList size={16} strokeWidth={1.75} aria-hidden />
            <span className="kit-menu__name" title={t('Saved prompts')}>{t('Saved prompts')}</span>
            <MenuShortcut shortcutKey="v" />
          </button>
          {/* ⌃R's prompt history, where the composer offers it beside the saved prompts (Composer.tsx). */}
          {prompts.history ? (
            <button type="button" className="kit-menu__item" data-menu-key="h" aria-keyshortcuts="h Control+R" onClick={() => { close(); prompts.history?.(); }}>
              <History size={16} strokeWidth={1.75} aria-hidden />
              <span className="kit-menu__name">{t('Prompt history')}</span>
              <span className="kit-menu__count">⌃R</span>
              <MenuShortcut shortcutKey="h" />
            </button>
          ) : null}
        </>
      ) : null}
      {failure ? (
        <p className="kit-menu__empty" role="alert">
          {failure}
        </p>
      ) : null}
    </>
  );
}
