import dayjs from 'dayjs';
import relativeTime from 'dayjs/plugin/relativeTime.js';
import {ArrowUpRight, ChevronDown, Hand, History, Pencil, Search, SlidersHorizontal, Trash2, TriangleAlert} from 'lucide-react';
import {useEffect, useId, useRef, useState} from 'react';
import {call, has, usePolled, useSetting, type Api, type Env} from '../env.ts';
import {Confirm, Dialog, Group, Page, PressableRow, Row, Section, Select, Spinner, Switch} from '../kit/Kit.tsx';
import {messageOf} from '../toasts.ts';
import {CATALOGUE, FIRST_LISTS, firstLists, isAlreadyAdded, type FilterList} from '../../platform/filter-lists.ts';
import {adblockStatus, filterOffer, hasListFailed, isListBusy, offered, canDelete, controlsCookies, COOKIE_OPTIONS, cookieDetail, customFilters, downloadDetail, filterLines, HISTORY_ENTRIES_READ, historyDetail, isBusy, isFilterUrl, isReady, ITEMS, listEdit, PERIODS, removal, ROWS, sinceOf, updateToast, withCustomFilter, withoutCustomFilter, type AdblockState, type ItemId, type Period, type Subscription} from './privacy.ts';
import {NeuralFilterSection} from './NeuralFilterSection.tsx';
import {t, uiLanguage} from '../../strings/t.ts';

dayjs.extend(relativeTime);
const arrow = <ArrowUpRight className="settings-row__arrow" size={16} strokeWidth={1.75} aria-hidden />;
/** Whether crash reports are on, from `getCrashReports()`: a boolean, or an object with `enabled` (V47). */
const crashReportsOn = (answer: unknown): boolean => (typeof answer === 'boolean' ? answer : (answer as {enabled?: unknown} | null)?.enabled === true);

function DeleteDialog({env, onClose}: {env: Env; onClose(): void}) {
  const {browser, toaster} = env;
  const [period, setPeriod] = useState<Period>();
  const [chosen, setChosen] = useState<ItemId[]>([]);
  const [isDeleting, setDeleting] = useState(false);
  const [failure, setFailure] = useState('');
  const [details, setDetails] = useState<Partial<Record<ItemId, string>>>({});
  // The details are worked out again when the period changes; one that cannot be worked out is simply absent.
  useEffect(() => {
    if (!period) return;
    let isCurrent = true;
    const since = sinceOf(period, Date.now());
    const set = (id: ItemId, text: string) => (isCurrent ? setDetails(before => ({...before, [id]: text})) : undefined);
    setDetails({});
    void browser.historyUrls?.(since, HISTORY_ENTRIES_READ).then(urls => set('history', historyDetail(urls)), () => {});
    void browser.cookieDomains?.().then(domains => set('cookies', cookieDetail(domains)), () => {});
    void browser.downloadsSince?.(since).then(count => set('downloads', downloadDetail(count)), () => {});
    return () => void (isCurrent = false);
  }, [period]);
  const remove = async () => {
    setFailure('');
    setDeleting(true);
    try {
      if (!browser.removeData) throw new Error(t('Browsing data can only be deleted from the extension.'));
      await browser.removeData(...removal(period!, chosen, Date.now()));
      toaster.show({kind: 'success', title: t('Browsing data deleted.')});
      onClose();
    } catch (error) {
      setFailure(messageOf(error) || t('Failed to delete browsing data.'));
      setDeleting(false);
    }
  };
  return (
    <Dialog
      title={t('Delete browsing data')}
      description={t('This clears your selected browsing data, such as cookies, cached files, and history.')}
      isOpen
      canDismiss={!isDeleting}
      onClose={onClose}
      width={448}
      error={failure}
      footer={
        <>
          <button type="button" className="kit-button kit-button--secondary" disabled={isDeleting} onClick={onClose}>
            {t('Cancel')}
          </button>
          <button type="button" className="kit-button kit-button--destructive" data-confirm disabled={!canDelete(period, chosen, isDeleting, browser.removeData !== undefined)} onClick={() => void remove()}>
            {isDeleting ? <Spinner /> : null}
            {t('Delete')}
          </button>
        </>
      }
    >
      <div className="settings-form settings-delete">
        <label className="settings-form__field">
          <span>{t('Period')}</span>
          <span className="settings-with-icon">
            <Select label={t('Period')} value={period} placeholder={t('Select..')} options={PERIODS.map(each => ({value: each.value, label: each.label}))} onChange={setPeriod} />
            {period === 'all' ? <TriangleAlert className="settings-delete__warning" size={16} strokeWidth={1.75} aria-label={t('Everything, with no way back')} /> : null}
          </span>
        </label>
        <fieldset className="settings-checks">
          <legend>{t('Items to delete')}</legend>
          {ITEMS.map(item => (
            <label key={item.id}>
              <input type="checkbox" checked={chosen.includes(item.id)} onChange={event => setChosen(event.target.checked ? [...chosen, item.id] : chosen.filter(id => id !== item.id))} />
              <span>
                {item.label}
                {details[item.id] ? <small>{details[item.id]}</small> : null}
              </span>
            </label>
          ))}
        </fieldset>
      </div>
    </Dialog>
  );
}

/** A custom filter is named by its place in the rules text, which a name two saved filters share cannot do. */
type Editing = {mode: 'url'; list?: Subscription} | {mode: 'custom'; at?: number};

/** Adds or edits one filter: a list by its address, or custom rules kept in the one rules text. */
function FilterEditor({adblock, editing, rulesText, onDone, onClose}: {adblock: Api; editing: Editing; rulesText: string; onDone(): void; onClose(): void}) {
  const isEditing = editing.mode === 'url' ? editing.list !== undefined : editing.at !== undefined;
  const editedFilter = editing.mode === 'custom' && editing.at !== undefined ? customFilters(rulesText)[editing.at] : undefined;
  const [mode, setMode] = useState(editing.mode);
  const [name, setName] = useState(editing.mode === 'url' ? (editing.list?.name ?? '') : (editedFilter?.name ?? ''));
  const [url, setUrl] = useState(editing.mode === 'url' ? (editing.list?.url ?? '') : '');
  const [rules, setRules] = useState(editedFilter?.rules ?? '');
  const [failure, setFailure] = useState('');
  const [isSaving, setSaving] = useState(false);
  const [isRemoving, setRemoving] = useState(false);
  const work = async (run: () => Promise<unknown>) => {
    setSaving(true);
    setFailure('');
    try {
      await run();
      onDone();
    } catch (error) {
      setFailure(messageOf(error) || t('Couldn’t update the ad blocker'));
      setSaving(false);
    }
  };
  const save = () =>
    work(async () => {
      if (mode === 'custom') return call(adblock, 'saveCustomRules', {rules: withCustomFilter(rulesText, {name: name.trim(), rules}, editing.mode === 'custom' ? editing.at : undefined)});
      const next = {url: url.trim(), name: name.trim()};
      const calls = editing.mode === 'url' && editing.list ? listEdit(editing.list, next) : [['add', next] as const];
      for (const [what, input] of calls) await (what === 'add' ? call(adblock, 'addSubscription', input) : call(adblock, 'removeSubscription', input));
    });
  const remove = () => work(() => (editing.mode === 'url' ? call(adblock, 'removeSubscription', editing.list!.id) : call(adblock, 'saveCustomRules', {rules: withoutCustomFilter(rulesText, editing.at!)})));
  // What Save still needs, first missing first.
  const missing = !name.trim()
    ? t('Add a name to continue.')
    : mode === 'url'
      ? isFilterUrl(url.trim()) ? undefined : url.trim() ? t('Use an https:// address, or http:// on your own network.') : t('Add the list’s URL to continue.')
      : rules.trim() ? undefined : t('Add your rules to continue.');
  const isValid = missing === undefined;
  return (
    <Dialog
      title={isEditing ? t('Edit {1}', name || 'filter') : t('Add filter')}
      isOpen
      canDismiss={!isSaving}
      onClose={onClose}
      width={448}
      why={isSaving ? undefined : missing}
      footer={
        <>
          {isEditing ? (
            <button type="button" className="kit-button kit-button--ghost settings-form__left" disabled={isSaving} onClick={() => setRemoving(true)}>
              {t('Remove')}
            </button>
          ) : null}
          <button type="button" className="kit-button kit-button--secondary" disabled={isSaving} onClick={onClose}>
            {t('Cancel')}
          </button>
          <button type="button" className="kit-button kit-button--default" disabled={!isValid || isSaving} onClick={() => void save()}>
            {t('Save')}
          </button>
        </>
      }
    >
      <div className="settings-form">
        {isEditing ? null : (
          <label className="settings-form__field">
            <span>{t('Kind of filter')}</span>
            <Select
              label={t('Kind of filter')}
              value={mode}
              options={[{value: 'url' as const, label: 'URL'}, {value: 'custom' as const, label: t('Custom')}]}
              onChange={setMode}
            />
          </label>
        )}
        <label className="settings-form__field">
          <span>{t('Name')}</span>
          <input className="kit-input" maxLength={256} placeholder="e.g. My filter" value={name} onChange={event => setName(event.target.value)} />
        </label>
        {mode === 'url' ? (
          <label className="settings-form__field">
            <span>URL</span>
            <input className="kit-input" type="url" placeholder="https://example.com/filters.txt" title={t('Enter an HTTPS URL, or an HTTP one on your own network')} value={url} onChange={event => setUrl(event.target.value)} />
          </label>
        ) : (
          <label className="settings-form__field">
            <span>{t('Filter rules')}</span>
            <textarea className="kit-input settings-textarea settings-textarea--rules" placeholder={'||ads.example.com^\n##.sponsored'} value={rules} onChange={event => setRules(event.target.value)} />
          </label>
        )}
        <p className="settings-form__error" role={failure ? 'alert' : undefined}>
          {failure}
        </p>
      </div>
      <Confirm
        question={isRemoving ? {title: t('Remove {1}?', name), description: t('This filter will be removed and its rules will stop applying.'), action: t('Remove')} : undefined}
        onAnswer={isConfirmed => {
          setRemoving(false);
          if (isConfirmed) void remove();
        }}
      />
    </Dialog>
  );
}

const languageNames = new Intl.DisplayNames([uiLanguage()], {type: 'language'});
/** A regional list's language, in the reader's own. */
const languageOf = (list: FilterList): string => (list.language ? (languageNames.of(list.language) ?? '') : '');
const REGIONAL = CATALOGUE.regional.toSorted((a, b) => languageOf(a).localeCompare(languageOf(b)));

function AdBlocker({env, adblock}: {env: Env; adblock: Api}) {
  const {toaster} = env;
  const configure = useId();
  const actions = useId();
  const anchor = (id: string) => `--${id.replace(/[^a-z0-9]/gi, '')}`;
  const [isChanging, setChanging] = useState(false);
  const hasLeft = useRef(false);
  useEffect(() => () => void (hasLeft.current = true), []);
  const [isAskingOff, setAskingOff] = useState(false);
  const [editing, setEditing] = useState<Editing>();
  const [search, setSearch] = useState('');
  const [couldNotAdd, setCouldNotAdd] = useState(false);
  type Read = {state?: AdblockState; lists?: Subscription[]; rules?: string; paused?: string[]; hasFailed: boolean};
  const read = async (): Promise<Read> => {
    try {
      const [state, lists, custom, paused] = await Promise.all([call<AdblockState>(adblock, 'getState'), call<Subscription[]>(adblock, 'getSubscriptions'), call<{rules: string}>(adblock, 'getCustomRules'), has(adblock, 'getPausedSites') ? call<string[]>(adblock, 'getPausedSites') : undefined]);
      return {state, lists, rules: custom.rules, ...(paused ? {paused} : {}), hasFailed: false};
    } catch {
      return {hasFailed: true};
    }
  };
  // Re-read every second while compiling, updating, or while a list is busy; otherwise now and then.
  const [now, askAgain] = usePolled(read, latest => (isBusy(latest?.state, false) || latest?.lists?.some(isListBusy) ? 1_000 : 15_000));
  const {state, lists, rules, paused} = now ?? {hasFailed: false};
  const ready = isReady(state, now?.hasFailed ?? false);
  const busy = isBusy(state, isChanging);
  const failed = (error: unknown) => toaster.show({kind: 'error', title: t('Couldn’t update the ad blocker'), description: messageOf(error)});
  const change = async (run: () => Promise<unknown>) => {
    setChanging(true);
    await run().catch(failed);
    askAgain();
    setChanging(false);
  };
  // An update runs as a job: one toast when it is over. A page that has gone stops asking; the job goes on without it.
  const follow = async (jobId: string | undefined) => {
    if (!jobId) return;
    for (;;) {
      await new Promise(resolve => setTimeout(resolve, 1_000));
      if (hasLeft.current) return;
      const progress = await call<{status?: string; error?: string}>(adblock, 'getSubscriptionUpdateProgress', jobId).catch(error => ({status: 'failed', error: messageOf(error)}));
      if (hasLeft.current) return;
      if (progress.status === 'running') continue;
      toaster.show(updateToast(progress));
      return askAgain();
    }
  };
  /** Adding a list waits for its update job. */
  const add = async (list: FilterList) => follow((await call<{updateJobId?: string}>(adblock, 'addSubscription', {url: list.url, name: list.title})).updateJobId);
  /** The first lists, in order. The row shows them arrive, and says so itself when they could not be added: no toast for each. */
  const addFirst = async (given: readonly FilterList[]) => {
    setCouldNotAdd(false);
    try {
      // The worker may be adding the same lists at this moment; the browser keeps one of each address.
      for (const list of given) await call(adblock, 'addSubscription', {url: list.url, name: list.title}).catch(error => (isAlreadyAdded(error) ? undefined : Promise.reject(error)));
    } catch {
      setCouldNotAdd(true);
    }
  };
  /** Turning on a blocker with no lists and no rules gives it the first lists. */
  const turnOn = () =>
    change(async () => {
      await call(adblock, 'setEnabled', true);
      await addFirst(firstLists({enabled: true, subscriptions: lists ?? [], rules: rules ?? ''}));
    });
  const offer = state?.enabled ? filterOffer(lists, rules, couldNotAdd) : undefined;
  /** The row's own way out: the first lists, or another download of the ones that did not arrive. */
  const takeOffer = () => change(() => (offer?.action === 'retry' ? call(adblock, 'startSubscriptionUpdate', {ids: lists!.filter(hasListFailed).map(list => list.id)}) : addFirst(FIRST_LISTS)));
  const custom = rules === undefined ? undefined : customFilters(rules);
  const matches = (text: string) => text.toLowerCase().includes(search.trim().toLowerCase());
  const shownCustom = (custom ?? []).map((filter, at) => ({...filter, at})).filter(filter => matches(filter.name));
  const shownLists = (lists ?? []).filter(list => matches(`${list.name ?? ''} ${list.url}`));
  const shownOffers = [
    [t('Recommended'), offered(CATALOGUE.recommended, lists, list => matches(list.title))],
    [t('Regional'), offered(REGIONAL, lists, list => matches(`${list.title} ${languageOf(list)}`))],
  ] as const;
  return (
    <Section title={t('Ad blocker')}>
      <Group>
        <div className="settings-row settings-row--iconed">
          <Hand size={20} strokeWidth={1.75} aria-hidden />
          <div className="settings-row__label">
            <span className="settings-row__title" data-settings-field={ROWS.adblock.title}>
              {ROWS.adblock.title}
            </span>
            <span className="settings-row__description">{adblockStatus(state, lists, time => dayjs(time).fromNow())}</span>
          </div>
          <Switch label={ROWS.adblock.title} isOn={state?.enabled ?? false} isDisabled={!ready || isChanging} onChange={isOn => (isOn ? void turnOn() : setAskingOff(true))} />
        </div>
        {state?.enabled ? (
          <div className="settings-row settings-row--iconed">
            <SlidersHorizontal size={20} strokeWidth={1.75} aria-hidden />
            <div className="settings-row__label">
              <span className="settings-row__title" data-settings-field={ROWS.filters.title}>
                {ROWS.filters.title}
              </span>
              {filterLines(lists, custom?.length, state.overLimitCount).map(line => (
                <span key={line} className="settings-row__description">
                  {line}
                </span>
              ))}
              {offer?.failure ? (
                <span className="settings-row__description settings-row__description--failure" role="alert">
                  {offer.failure}
                </span>
              ) : null}
            </div>
            {offer ? (
              <button type="button" className={offer.failure ? 'kit-button kit-button--outline' : 'kit-button kit-button--default'} disabled={!ready || busy} onClick={() => void takeOffer()}>
                {offer.label}
              </button>
            ) : null}
            <button type="button" aria-haspopup="dialog" className="kit-button kit-button--outline" disabled={!ready || busy} popoverTarget={configure} style={{anchorName: anchor(configure)}}>
              {t('Configure')}
            </button>
            <div id={configure} popover="auto" className="kit-menu kit-menu--end settings-filters" style={{positionAnchor: anchor(configure), width: 288, maxWidth: 288}}>
              <label className="kit-menu__search-row">
                <Search size={16} strokeWidth={1.75} aria-hidden />
                <input className="kit-menu__search" aria-label={t('Search filters')} placeholder={t('Search filters')} value={search} onChange={event => setSearch(event.target.value)} />
              </label>
              <hr className="kit-menu__separator" />
              <div className="kit-menu__list">
                {shownCustom.length ? <div className="kit-menu__label">{t('Custom')}</div> : null}
                {shownCustom.map(filter => (
                  <div key={filter.at} className="kit-menu__row">
                    <span className="kit-menu__item settings-filters__unboxed">
                      <span className="kit-menu__name" title={filter.name}>
                        {filter.name}
                      </span>
                    </span>
                    <button type="button" className="kit-menu__action" aria-label={t('Edit {1}', filter.name)} onClick={() => setEditing({mode: 'custom', at: filter.at})}>
                      <Pencil size={14} strokeWidth={1.75} aria-hidden />
                    </button>
                  </div>
                ))}
                {shownLists.length ? <div className="kit-menu__label">{t('In use')}</div> : null}
                {shownLists.map(list => (
                  <div key={list.id} className="kit-menu__row">
                    <label className="kit-menu__item">
                      <input type="checkbox" checked={list.enabled} disabled={busy} onChange={event => void change(() => call(adblock, 'setSubscriptionEnabled', list.id, event.target.checked))} />
                      <span className="kit-menu__name" title={list.name ?? list.url}>
                        {list.name ?? list.url}
                      </span>
                    </label>
                    <button type="button" className="kit-menu__action" aria-label={t('Edit {1}', list.name ?? list.url)} onClick={() => setEditing({mode: 'url', list})}>
                      <Pencil size={14} strokeWidth={1.75} aria-hidden />
                    </button>
                  </div>
                ))}
                {shownOffers.map(([title, shown]) =>
                  shown.length ? (
                    <div key={title} role="group" aria-label={title}>
                      <div className="kit-menu__label">{title}</div>
                      {shown.map(list => (
                        // Ticking a list not yet in use adds it.
                        <label key={list.id} className="kit-menu__item">
                          <input type="checkbox" checked={false} disabled={busy} onChange={() => void change(() => add(list))} />
                          <span className="kit-menu__name" title={list.title}>
                            {list.title}
                          </span>
                          {list.language ? <span className="settings-filters__language">{languageOf(list)}</span> : null}
                        </label>
                      ))}
                    </div>
                  ) : null,
                )}
                {shownCustom.length + shownLists.length + shownOffers.reduce((count, [, shown]) => count + shown.length, 0) === 0 ? <p className="kit-menu__empty">{t('No matching filters')}</p> : null}
              </div>
              <hr className="kit-menu__separator" />
              <button type="button" className="kit-menu__item" onClick={() => setEditing({mode: 'url'})}>
                {t('Add filter')}
              </button>
            </div>
            <button type="button" aria-haspopup="menu" className="kit-button kit-button--outline kit-button--icon" aria-label={t('Filter actions')} disabled={!ready || busy} popoverTarget={actions} style={{anchorName: anchor(actions)}}>
              <ChevronDown size={16} strokeWidth={1.75} aria-hidden />
            </button>
            <div id={actions} popover="auto" className="kit-menu kit-menu--end" role="menu" style={{positionAnchor: anchor(actions)}}>
              <button type="button" role="menuitem" className="kit-menu__item" disabled={!lists?.length} onClick={() => void change(async () => void follow((await call<{jobId?: string}>(adblock, 'startSubscriptionUpdate'))?.jobId))}>
                {t('Update')}
              </button>
              <button type="button" role="menuitem" className="kit-menu__item" onClick={() => void change(() => call(adblock, 'clearEngineCache').then(() => toaster.show({kind: 'success', title: t('Filter cache cleared')})))}>
                {t('Clear cache')}
              </button>
              <button type="button" role="menuitem" className="kit-menu__item" onClick={() => env.open('aux://adblock-internals')}>
                {t('Debug')}
              </button>
            </div>
          </div>
        ) : null}
        {state?.enabled && paused?.length ? (
          <>
            <Row {...ROWS.paused} />
            {paused.map(host => (
              <Row key={host} title={host}>
                <button type="button" className="kit-button kit-button--outline" disabled={isChanging} onClick={() => void change(() => call(adblock, 'resumeSite', host))}>
                  {t('Resume')}
                </button>
              </Row>
            ))}
          </>
        ) : null}
      </Group>
      <Confirm
        question={isAskingOff ? {title: t('Turn off the ad blocker?'), description: t('Sites will be able to load ads and trackers until you turn blocking back on.'), action: t('Disable')} : undefined}
        onAnswer={isConfirmed => {
          setAskingOff(false);
          if (isConfirmed) void change(() => call(adblock, 'setEnabled', false));
        }}
      />
      {editing ? <FilterEditor adblock={adblock} editing={editing} rulesText={rules ?? ''} onClose={() => setEditing(undefined)} onDone={() => (setEditing(undefined), askAgain())} /> : null}
    </Section>
  );
}

function Cookies({env}: {env: Env}) {
  const setting = env.browser.thirdPartyCookies;
  const bridge = env.bridge;
  const [control, setControl] = useState<string>();
  const [cookies, setCookies] = useSetting<boolean>(
    setting && {
      read: async () => {
        const {value, levelOfControl} = await setting.get();
        setControl(levelOfControl);
        return value;
      },
      // The browser's own setting, else the bridge command as a fallback.
      write: async next => {
        await setting.set(next).catch(error => (bridge ? bridge('Aux.setThirdPartyCookies', {value: next ? 'allow' : 'block'}) : Promise.reject(error)));
        env.toaster.show({kind: 'success', title: t('Third-party cookie setting updated.')});
      },
      toaster: env.toaster,
      failure: t('Failed to update cookie settings.'),
    },
  );
  return (
    <div className="settings-row settings-privacy-cookies">
      <div className="settings-row__label">
        <span className="settings-row__title" data-settings-field={ROWS.cookies.title}>
          {ROWS.cookies.title}
        </span>
        <span className="settings-row__description">{ROWS.cookies.description}</span>
      </div>
      <Select label={ROWS.cookies.title} value={cookies.value} options={COOKIE_OPTIONS} placeholder={setting && !cookies.isLoaded ? t('Loading…') : '-'} isDisabled={!setting || !cookies.isLoaded || cookies.isSaving || !controlsCookies(control)} onChange={setCookies} />
    </div>
  );
}

export function Privacy({env}: {env: Env}) {
  const {prefs} = env;
  const [isDeleting, setDeleting] = useState(false);
  const crashCalls = has(prefs, 'getCrashReports', 'setCrashReports') ? prefs : undefined;
  const [crash, setCrash] = useSetting<boolean>(crashCalls && {read: async () => crashReportsOn(await call<unknown>(crashCalls, 'getCrashReports')), write: next => call(crashCalls, 'setCrashReports', next), toaster: env.toaster, failure: t('Couldn’t save your crash report choice.')});
  return (
    <Page title={t('Privacy & Security')}>
      <Section title={t('Browsing history')}>
        <Group>
          <div className="settings-row settings-row--iconed">
            <Trash2 size={20} strokeWidth={1.75} aria-hidden />
            <div className="settings-row__label">
              <span className="settings-row__title" data-settings-field={ROWS.delete.title}>
                {ROWS.delete.title}
              </span>
              <span className="settings-row__description">{ROWS.delete.description}</span>
            </div>
            <button type="button" aria-haspopup="dialog" className="kit-button kit-button--destructive" onClick={() => setDeleting(true)}>
              {t('Delete')}
            </button>
          </div>
          <PressableRow title={ROWS.view.title} leading={<History size={20} strokeWidth={1.75} aria-hidden />} onPress={() => env.open('aux://history/')} trailing={arrow} />
        </Group>
      </Section>
      {env.adblock ? <AdBlocker env={env} adblock={env.adblock} /> : null}
      <NeuralFilterSection env={env} />
      <Section title={t('Privacy')}>
        <Group>
          <Cookies env={env} />
          {crashCalls ? (
            <div className="settings-row">
              <div className="settings-row__label">
                <span className="settings-row__title" data-settings-field={ROWS.crash.title}>
                  {ROWS.crash.title}
                </span>
                <span className="settings-row__description">{ROWS.crash.description}</span>
              </div>
              <Switch label={ROWS.crash.title} isOn={crash.value ?? false} isDisabled={!crash.isLoaded || crash.isSaving} onChange={setCrash} />
            </div>
          ) : null}
        </Group>
        <Group>
          <PressableRow {...ROWS.site} onPress={() => env.open('aux://settings/content')} trailing={arrow} />
          <PressableRow {...ROWS.advanced} onPress={() => env.open('aux://settings/security')} trailing={arrow} />
        </Group>
      </Section>
      {isDeleting ? <DeleteDialog env={env} onClose={() => setDeleting(false)} /> : null}
    </Page>
  );
}
