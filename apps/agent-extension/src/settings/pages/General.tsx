import {ChevronRight, GripVertical, Plus, X} from 'lucide-react';
import {lazy, Suspense, useEffect, useLayoutEffect, useRef, useState} from 'react';
import {call, has, useLoaded, usePolled, useSetting, useStored, type Env} from '../env.ts';
import {Dialog, Group, Page, PressableRow, Row, Section, Select, Skeleton, Spinner, Switch, useMovedHandleFocus} from '../kit/Kit.tsx';
import {messageOf, type Toast} from '../toasts.ts';
import type {ImportKind} from './ImportDialog.tsx';
import {ScreenshotStyleRows} from './ScreenshotStyle.tsx';
import {bannerText, canSaveLanguages, cliVersionLine, healthPollMs, isMovingStatus, languageSummary, languagesToSave, NEW_TAB_MODE_KEY, ROWS, SCREENSHOT_KEY, SERVICE_LAG_KEY, serviceDescription, UPDATE_RECHECK_MS, updateDescription, resetSearchRanking, type CliVersion, type DefaultBrowserState, type HealthAnswer, type Language, type AutomaticUpdates, type RememberedLag, type UpdateCheck} from './general.ts';
import {t} from '../../strings/t.ts';
import {TROUBLESHOOT_PAGE} from '../../feedback/routes.ts';

/** The Apps list loads with its rows, after the page shows (GeneralApps.tsx). Its section and heading are the page's own
 * from the first draw, so a search that lands on Apps keeps its place and highlight when the list arrives. */
const AppsList = lazy(() => import('./GeneralApps.tsx').then(module => ({default: module.AppsList})));
/** Dialogs open only on a press, so their code stays out of General's first paint. */
const loadImportDialog = () => import('./ImportDialog.tsx').then(module => ({default: module.ImportDialog}));
const ImportDialog = lazy(loadImportDialog);
const RoutingDialog = lazy(() => import('./GeneralDialogs.tsx').then(module => ({default: module.RoutingDialog})));
const CleanupDialog = lazy(() => import('./GeneralDialogs.tsx').then(module => ({default: module.CleanupDialog})));
/** An app's row while the list is read, and while the section's code loads. */
export function AppLoadingRow() {
  return (
    <div className="settings-row settings-site" aria-busy>
      <Skeleton width={32} height={32} radius="calc(var(--aux-radius-lg) * var(--aux-corner-extent))" />
      <Skeleton width={160} height={14} />
    </div>
  );
}

const DOWNLOAD_NAMES_KEY = 'aux.smartDownloadNames.v1';
type Engines = {searchEngines: {id: string; name: string}[]; defaultEngineId: string};
type Languages = {preferredLanguages: string[]; spellCheckEnabled: boolean; spellCheckSupported: boolean};

/** macOS answers "Use Aux or keep the other?" in a dialog of its own, after the browser's call has returned, and the
 * default can change in System Settings: the banner reads again whenever the window has the person back. */
const whenBack = (refresh: () => void) => {
  const back = () => (document.visibilityState === 'visible' ? refresh() : undefined);
  window.addEventListener('focus', back);
  document.addEventListener('visibilitychange', back);
  return () => (window.removeEventListener('focus', back), document.removeEventListener('visibilitychange', back));
};

function DefaultBrowserBanner({env}: {env: Env}) {
  const prefs = has(env.prefs, 'getDefaultBrowserState', 'setAsDefaultBrowser') ? env.prefs : undefined;
  const [state, setState] = useSetting<DefaultBrowserState>(
    prefs && {read: () => call(prefs, 'getDefaultBrowserState'), write: () => call(prefs, 'setAsDefaultBrowser'), toaster: env.toaster, failure: t('Could not set Aux as the default browser.'), after: 'read-again'},
    whenBack,
  );
  const text = bannerText(state.value);
  if (!text) return null;
  return (
    <Group isBorderless>
      <div className="settings-row settings-banner">
        <span className="settings-banner__mark" aria-hidden />
        <span className="settings-banner__text">{text}</span>
        <button type="button" className="kit-button settings-banner__button" disabled={!state.value!.canSet || state.isSaving} onClick={() => setState(state.value!)}>
          {state.isSaving ? <Spinner /> : null}
          {t('Set as default')}
        </button>
      </div>
    </Group>
  );
}

type DownloadSettings = {folder: string; ask: boolean; canChangeFolder: boolean; canChangeAsk: boolean};

export function DownloadRows({env}: {env: Env}) {
  const prefs = env.prefs!;
  const failure = (error: unknown) => env.toaster.show({kind: 'error', title: messageOf(error) || t('Could not update downloads.')});
  const read = useLoaded(() => call<DownloadSettings>(prefs, 'getDownloadSettings'), [prefs], failure);
  const [busy, setBusy] = useState(false);
  const change = async (ask?: boolean) => {
    setBusy(true);
    try {
      if (ask === undefined) {
        const picked = await env.bridge?.('Aux.pickDirectory', {prompt: t('Choose a download folder')}) as {path?: string} | undefined;
        if (!picked?.path) return;
        await call(prefs, 'setDownloadSettings', {folder: picked.path});
      } else {
        await call(prefs, 'setDownloadSettings', {ask});
      }
      read.reread();
    } catch (error) {
      failure(error);
    } finally {
      setBusy(false);
    }
  };
  const settings = read.value;
  if (read.failure && !settings) return <Row title={ROWS.downloadFolder.title}>
    <button type="button" className="kit-button kit-button--secondary" onClick={read.retry}>{t('Retry')}</button>
  </Row>;
  return <>
    <Row title={ROWS.downloadFolder.title} description={settings?.folder}>
      <button type="button" className="kit-button kit-button--secondary" disabled={busy || !settings?.canChangeFolder || !env.bridge} onClick={() => void change()}>{t('Change')}</button>
    </Row>
    <Row title={ROWS.askDownload.title}>
      <Switch label={ROWS.askDownload.title} isOn={settings?.ask ?? false} isDisabled={busy || !settings?.canChangeAsk} onChange={ask => void change(ask)} />
    </Row>
  </>;
}

/** A switch row over one pair of browser calls; left out when the pair is missing. */
function PrefSwitch({env, row, get, set, failure, movesAtOnce = false, loading}: {env: Env; row: {title: string; description?: string}; get: string; set: string; failure: string; movesAtOnce?: boolean; loading?: string}) {
  const prefs = has(env.prefs, get, set) ? env.prefs : undefined;
  const [state, change] = useSetting<boolean>(prefs && {read: () => call(prefs, get), write: next => call(prefs, set, next), toaster: env.toaster, failure, movesAtOnce});
  if (!prefs) return null;
  return (
    <Row title={row.title} description={!state.isLoaded && loading ? loading : row.description}>
      <Switch label={row.title} isOn={state.value ?? false} isDisabled={!state.isLoaded || state.isSaving} onChange={change} />
    </Row>
  );
}

/** A switch row over one key of the profile's storage. `absentIsOn`: anything but `false` is on. */
function ProfileSwitch({env, row, storageKey, failure, absentIsOn = false, unavailable}: {env: Env; row: {title: string; description?: string}; storageKey: string; failure: string; absentIsOn?: boolean; unavailable?: string}) {
  const profile = env.profile;
  const [state, change] = useSetting<boolean>(profile && {read: async () => (absentIsOn ? (await profile.get(storageKey)) !== false : (await profile.get(storageKey)) === true), write: next => profile.set(storageKey, next), toaster: env.toaster, failure, movesAtOnce: !absentIsOn});
  if (!profile && !unavailable) return null;
  return (
    <Row title={row.title} description={profile ? row.description : unavailable}>
      <Switch label={row.title} isOn={state.value ?? absentIsOn} isDisabled={!profile || !state.isLoaded || state.isSaving} onChange={change} />
    </Row>
  );
}


function ResetSearchRankingRow({env}: {env: Env}) {
  const [isResetting, setResetting] = useState(false);
  const reset = async () => {
    setResetting(true);
    try {
      await resetSearchRanking(env.profile);
      env.toaster.show({kind: 'success', title: t('Search ranking reset.')});
    } catch (error) {
      env.toaster.show({kind: 'error', title: messageOf(error) || t('Could not reset search ranking.')});
    } finally {
      setResetting(false);
    }
  };
  return (
    <Row {...ROWS.resetSearchRanking}>
      <button type="button" className="kit-button kit-button--secondary" disabled={isResetting || !env.profile?.resetRanking} onClick={() => void reset()}>
        {isResetting ? <Spinner /> : null}
        {t('Reset')}
      </button>
    </Row>
  );
}

function SearchEngine({env}: {env: Env}) {
  const prefs = has(env.prefs, 'getSearchEngines', 'setDefaultSearchEngine') ? env.prefs : undefined;
  const [state, change] = useSetting<Engines>(prefs && {read: () => call(prefs, 'getSearchEngines'), write: next => call(prefs, 'setDefaultSearchEngine', next.defaultEngineId), toaster: env.toaster, failure: t('Could not update search engine.'), after: 'read-again'});
  const engines = state.value?.searchEngines ?? [];
  return (
    <Row title={ROWS.searchEngine.title} description={prefs ? ROWS.searchEngine.description : t('Search engine settings are unavailable')}>
      <Select label={ROWS.searchEngine.title} value={state.value?.defaultEngineId} options={engines.map(engine => ({value: engine.id, label: engine.name}))} placeholder={prefs ? t('Select..') : t('Unavailable')} isDisabled={!prefs || state.isSaving || !engines.length} onChange={defaultEngineId => change({searchEngines: engines, defaultEngineId})} />
    </Row>
  );
}

function NewTabMode({env}: {env: Env}) {
  const [stored, setMode] = useStored(env, NEW_TAB_MODE_KEY);
  const mode = stored === 'ask' ? 'ask' : 'search';
  return (
    <Row {...ROWS.newTabMode}>
      <Select label={ROWS.newTabMode.title} value={mode} options={[{value: 'search', label: t('Search')}, {value: 'ask', label: t('Aux')}]} onChange={setMode} />
    </Row>
  );
}

function LanguagesDialog({supported, saved, isSaving, failure, onSave, onClose}: {supported: readonly Language[]; saved: readonly string[]; isSaving: boolean; failure: string; onSave(codes: string[]): void; onClose(): void}) {
  const [chosen, setChosen] = useState<string[]>([...saved]);
  const [dragged, setDragged] = useState<number>();
  const focus = useMovedHandleFocus(chosen);
  const left = supported.filter(language => !chosen.includes(language.code));
  const move = (from: number, to: number) => {
    if (to < 0 || to >= chosen.length || from === to) return;
    const next = [...chosen];
    next.splice(to, 0, ...next.splice(from, 1));
    setChosen(next);
  };
  return (
    <Dialog
      title={t('Preferred languages')}
      description={t('Sites that support these choices prefer the highest language on your list.')}
      isOpen
      canDismiss={!isSaving}
      onClose={onClose}
      width={448}
      error={failure}
      footer={
        <>
          <button type="button" className="kit-button kit-button--secondary" disabled={isSaving} onClick={onClose}>
            {t('Cancel')}
          </button>
          <button type="button" className="kit-button kit-button--default" disabled={!canSaveLanguages(chosen, saved, isSaving)} onClick={() => onSave(languagesToSave(chosen, supported))}>
            {isSaving ? <Spinner /> : null}
            {t('Save')}
          </button>
        </>
      }
    >
      <ol className="settings-languages" aria-label={t('Preferred languages, in order')}>
        {chosen.map((code, index) => (
          <li key={code} className="settings-languages__row" data-dragged={dragged === index} draggable onDragStart={() => setDragged(index)} onDragEnd={() => setDragged(undefined)} onDragOver={event => (event.preventDefault(), dragged !== undefined && dragged !== index ? (move(dragged, index), setDragged(index)) : undefined)}>
            <button
              ref={focus.ref(code)}
              type="button"
              className="kit-button kit-button--ghost kit-button--icon-xs settings-languages__handle"
              aria-label={t('Move {1}. Arrow up and down reorder.', supported.find(language => language.code === code)?.displayName ?? code)}
              onKeyDown={event => {
                if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
                event.preventDefault();
                focus.moved(code);
                move(index, index + (event.key === 'ArrowUp' ? -1 : 1));
              }}
            >
              <GripVertical size={14} strokeWidth={1.75} aria-hidden />
            </button>
            <Select label={t('Language {1}', index + 1)} value={code} placeholder={t('Select..')} options={supported.map(language => ({value: language.code, label: language.displayName, isDisabled: language.code !== code && chosen.includes(language.code)}))} onChange={next => setChosen(chosen.map((each, at) => (at === index ? next : each)))} />
            <button type="button" className="kit-button kit-button--ghost kit-button--icon-sm" aria-label={t('Remove')} onClick={() => setChosen(chosen.filter((_, at) => at !== index))}>
              <X size={14} strokeWidth={1.75} aria-hidden />
            </button>
          </li>
        ))}
      </ol>
      <label className="settings-languages__add">
        <Plus size={14} strokeWidth={1.75} aria-hidden />
        <Select<string | undefined> label={t('Add a language')} value={undefined} placeholder={t('Add')} isSmall isDisabled={!left.length} options={left.map(language => ({value: language.code, label: language.displayName}))} onChange={code => (code ? setChosen([...chosen, code]) : undefined)} />
      </label>
    </Dialog>
  );
}

function LanguageRows({env}: {env: Env}) {
  const prefs = has(env.prefs, 'getLanguageSettings', 'getSupportedLanguages', 'setPreferredLanguages', 'setSpellCheckEnabled') ? env.prefs : undefined;
  const [supported, setSupported] = useState<Language[]>();
  const [isDialogOpen, setDialogOpen] = useState(false);
  // The list is saved from its dialog, so a failed save is said there: a toast would be drawn behind it.
  const [saveFailure, setSaveFailure] = useState('');
  const isOpenNow = useRef(false);
  isOpenNow.current = isDialogOpen;
  const [languages, setLanguages] = useSetting<Languages>(
    prefs && {read: () => call(prefs, 'getLanguageSettings'), write: next => call(prefs, 'setPreferredLanguages', next.preferredLanguages), toaster: {...env.toaster, show: toast => (isOpenNow.current ? setSaveFailure(toast.title) : env.toaster.show(toast))}, failure: t('Could not update preferred languages.'), after: 'read-again'},
  );
  const [spell, setSpell] = useSetting<boolean>(prefs && {read: async () => (await call<Languages>(prefs, 'getLanguageSettings')).spellCheckEnabled, write: next => call(prefs, 'setSpellCheckEnabled', next), toaster: env.toaster, failure: t('Could not update spell check.')});
  useEffect(() => void (prefs ? call<{languages: Language[]}>(prefs, 'getSupportedLanguages').then(reply => setSupported(reply.languages), () => setSupported([])) : undefined), [prefs]);
  const isLoaded = languages.isLoaded && supported !== undefined;
  const saved = languages.value?.preferredLanguages ?? [];
  // The dialog closes once its save has landed, and stays open with the reason when it failed.
  const [savingFrom, setSavingFrom] = useState<string[]>();
  useEffect(() => {
    if (!savingFrom || languages.isSaving) return;
    if (saved !== savingFrom) setDialogOpen(false);
    setSavingFrom(undefined);
  }, [languages.isSaving, saved, savingFrom]);
  const unavailable = (loading: string, missing: string) => (!prefs ? missing : !isLoaded ? loading : undefined);
  return (
    <>
      <Row title={ROWS.languages.title} description={unavailable(t('Loading language settings...'), t('Language settings are unavailable')) ?? languageSummary(saved, supported ?? [])}>
        <button type="button" className="kit-button kit-button--outline" disabled={!isLoaded || !supported?.length} onClick={() => setDialogOpen(true)}>
          {t('Configure')}
        </button>
      </Row>
      <Row title={ROWS.spellCheck.title} description={unavailable(t('Loading language settings...'), t('Spell check settings are unavailable')) ?? (languages.value?.spellCheckSupported ? ROWS.spellCheck.description : t('Spell check is unavailable for your preferred languages'))}>
        <Switch label={ROWS.spellCheck.title} isOn={spell.value ?? false} isDisabled={!isLoaded || !languages.value?.spellCheckSupported || spell.isSaving} onChange={setSpell} />
      </Row>
      {isDialogOpen && supported ? <LanguagesDialog supported={supported} saved={saved} isSaving={languages.isSaving} failure={saveFailure} onClose={() => (setSaveFailure(''), setDialogOpen(false))} onSave={preferredLanguages => (setSaveFailure(''), setSavingFrom(saved), setLanguages({...languages.value!, preferredLanguages}))} /> : null}
    </>
  );
}

function BrowserRow({env}: {env: Env}) {
  const prefs = has(env.prefs, 'getBrowserVersion', 'checkForUpdates') ? env.prefs : undefined;
  const [version, setVersion] = useState<string>();
  const [check, setCheck] = useState<UpdateCheck>();
  const [isChecking, setChecking] = useState(false);
  const ask = async (isUserInitiated: boolean) => {
    if (!prefs) return;
    setChecking(true);
    setCheck(await call<UpdateCheck>(prefs, 'checkForUpdates', isUserInitiated).catch(error => ({message: messageOf(error) || t('Update check failed.')})));
    setChecking(false);
  };
  useEffect(() => {
    if (!prefs) return;
    void call<string>(prefs, 'getBrowserVersion').then(setVersion, () => {});
    void ask(false);
  }, [prefs]);
  // A status that is still moving is asked about again, quietly.
  useEffect(() => {
    if (!isMovingStatus(check?.status)) return;
    const timer = setTimeout(() => void ask(false), UPDATE_RECHECK_MS);
    return () => clearTimeout(timer);
  }, [check]);
  return (
    <Row title={ROWS.browser.title} description={updateDescription(version, check, prefs !== undefined)}>
      <button type="button" className="kit-button kit-button--default" disabled={!prefs || isChecking} onClick={() => void ask(true)}>
        {isChecking ? <Spinner /> : null}
        {t('Check for updates')}
      </button>
    </Row>
  );
}

/** Sparkle's own setting, on unless switched off: an update downloads in the background and is installed when Aux quits.
 * Nothing restarts Aux for it. A build without the updater has no row. */
function AutomaticUpdatesRow({env}: {env: Env}) {
  const prefs = has(env.prefs, 'getAutomaticUpdates', 'setAutomaticUpdates') ? env.prefs : undefined;
  const [state, change] = useSetting<AutomaticUpdates>(prefs && {read: () => call(prefs, 'getAutomaticUpdates'), write: next => call(prefs, 'setAutomaticUpdates', next.enabled), toaster: env.toaster, failure: t('Could not update this setting.')});
  if (!prefs || state.value?.available === false) return null;
  return (
    <Row {...ROWS.automaticUpdates}>
      <Switch label={ROWS.automaticUpdates.title} isOn={state.value?.enabled ?? true} isDisabled={!state.isLoaded || state.isSaving} onChange={enabled => change({available: true, enabled})} />
    </Row>
  );
}

function ServiceRow({env}: {env: Env}) {
  const [version, setVersion] = useState<string>();
  useEffect(() => void (has(env.prefs, 'getBrowserVersion') ? call<string>(env.prefs, 'getBrowserVersion').then(setVersion, () => {}) : undefined), [env.prefs]);
  const [answer] = usePolled<{health: HealthAnswer}>(async () => ({health: await env.health()}), latest => healthPollMs(latest?.health));
  let remembered: RememberedLag | null = null;
  try {
    remembered = JSON.parse(env.localStorage.getItem(SERVICE_LAG_KEY) ?? 'null') as RememberedLag | null;
  } catch {
    remembered = null;
  }
  const {description, remember} = serviceDescription(answer?.health, env.manifestVersion, version, remembered ?? undefined);
  useEffect(() => void (remember ? env.localStorage.setItem(SERVICE_LAG_KEY, JSON.stringify(remember)) : undefined), [remember?.lag, remember?.startedAt]);
  return <Row title={ROWS.service.title} description={description} />;
}

type CliUpdateItem = CliVersion & {
  id: string;
  label: string;
  product: string;
  updateCommand: string | null;
  updating: boolean;
  latestCheckedAt?: number | null;
};

type UpdatesStatus = {
  clis: CliUpdateItem[];
  homebrew: {brewInstalled: boolean; auxInstalledViaHomebrew: boolean};
  summary: {installedCliCount: number; outdatedCliCount: number; updatableCliCount: number};
};

async function updateClis(daemon: Env['daemon'], accountId: number, cli?: CliUpdateItem): Promise<Omit<Toast, 'id'>> {
  try {
    if (cli) {
      const res = (await daemon.mutate('updates.updateCli', {accountId, id: cli.id})) as {ok: boolean; newVersion?: string | null; error?: string};
      if (!res.ok) return {kind: 'error', title: res.error || t('Could not update {1}.', cli.product)};
      return {kind: 'success', title: res.newVersion ? t('{1} updated to {2}.', cli.product, res.newVersion) : t('{1} updated.', cli.product)};
    }
    const res = (await daemon.mutate('updates.updateAllClis', {accountId, onlyOutdated: false})) as {updated: number; failed: number};
    return {
      kind: res.failed === 0 ? 'success' : 'error',
      title: res.failed === 0
        ? t('Updated {1} agent CLI(s).', String(res.updated))
        : t('Updated {1} CLI(s); {2} failed.', String(res.updated), String(res.failed)),
    };
  } catch (error) {
    return {kind: 'error', title: messageOf(error) || (cli ? t('Could not update {1}.', cli.product) : t('Could not update agent CLIs.'))};
  }
}

function AgentCliUpdatesRow({env}: {env: Env}) {
  const {daemon, subscribe, toaster} = env;
  const [listing, setListing] = useState<{status: UpdatesStatus; update(cli?: CliUpdateItem): Promise<void>}>();
  const [isLoading, setLoading] = useState(true);
  const [updating, setUpdating] = useState<CliUpdateItem | 'all'>();

  useLayoutEffect(() => {
    // A profile change invalidates the rows and their actions, even if the same account is selected again.
    type Scope = {accountId?: number; busy?: boolean};
    let current: Scope | undefined;
    let latestRead = 0;

    function reset() {
      current = {};
      setListing(undefined);
      setUpdating(undefined);
      void load(false);
    }

    function matches(scope: Scope, accountId: number) {
      if (scope !== current) return false;
      if (scope.accountId === accountId) return true;
      reset();
      return false;
    }

    async function update(scope: Scope, accountId: number, cli?: CliUpdateItem) {
      if (scope !== current || scope.busy) return;
      scope.busy = true;
      setUpdating(cli ?? 'all');
      try {
        if (!matches(scope, (await daemon.binding()).accountId)) return;
        const toast = await updateClis(daemon, accountId, cli);
        if (scope !== current || !matches(scope, (await daemon.binding()).accountId)) return;
        toaster.show(toast);
        await load(true);
      } catch (error) {
        if (scope === current) toaster.show({kind: 'error', title: messageOf(error) || t('Could not update agent CLIs.')});
      } finally {
        if (scope === current) {
          scope.busy = false;
          setUpdating(undefined);
        }
      }
    }

    async function load(refresh: boolean) {
      const scope = current;
      if (!scope) return;
      const read = ++latestRead;
      setLoading(true);
      try {
        const {accountId} = await daemon.binding();
        if (scope !== current || read !== latestRead) return;
        scope.accountId ??= accountId;
        if (!matches(scope, accountId)) return;
        const status = (await daemon.query('updates.status', {accountId, refresh})) as UpdatesStatus;
        if (scope !== current || read !== latestRead) return;
        const binding = await daemon.binding();
        if (read === latestRead && matches(scope, binding.accountId)) setListing({status, update: cli => update(scope, accountId, cli)});
      } catch {
        // Leave unavailable state when the daemon is offline.
      } finally {
        if (scope === current && read === latestRead) setLoading(false);
      }
    }

    const stopBinding = daemon.onBindingChanged?.(reset);
    const unsubscribe = subscribe?.(['updates:changed'], ({data}) => {
      if (data.accountId == null || current?.accountId == null || data.accountId === current.accountId) void load(true);
    }, () => void load(true));
    reset();
    return () => {
      current = undefined;
      stopBinding?.();
      unsubscribe?.();
    };
  }, [daemon, subscribe, toaster]);

  const status = listing?.status;
  const isUpdatingAll = updating === 'all';
  const updatingId = isUpdatingAll ? undefined : updating?.id;
  const clis = status?.clis ?? [];
  const updatableCount = status?.summary.updatableCliCount ?? 0;
  const outdatedCount = status?.summary.outdatedCliCount ?? 0;
  const summaryText = isLoading && !status
    ? t('Checking installed agent CLIs…')
    : !status
      ? t('Connect to Aux’s background service to manage CLI updates.')
      : clis.length === 0
        ? t('No local agent CLIs detected on this Mac.')
        : outdatedCount > 0
          ? t('{1} installed · {2} needs update', String(clis.length), String(outdatedCount))
          : t('{1} installed · all compatible', String(clis.length));

  return (
    <>
      <Row title={ROWS.agentClis.title} description={summaryText}>
        <button
          type="button"
          className="kit-button kit-button--secondary"
          disabled={!status || updatableCount === 0 || isUpdatingAll || Boolean(updatingId)}
          onClick={() => void listing?.update()}
        >
          {isUpdatingAll ? <Spinner /> : null}
          {t('Update all')}
        </button>
      </Row>
      {clis.map(cli => {
        const busy = updatingId === cli.id || isUpdatingAll || cli.updating;
        const {line, hint} = cliVersionLine(cli);
        return (
          <Row key={cli.id} title={cli.product} description={line} hint={hint}>
            <button
              type="button"
              className="kit-button kit-button--outline"
              disabled={!cli.updateCommand || busy || Boolean(updatingId)}
              onClick={() => void listing?.update(cli)}
            >
              {busy ? <Spinner /> : null}
              {t('Update')}
            </button>
          </Row>
        );
      })}
    </>
  );
}

export function General({env}: {env: Env}) {
  const {prefs} = env;
  const hasPip = has(prefs, 'getAutoPipEnabled', 'setAutoPipEnabled');
  const hasRouting = has(prefs, 'getRoutingState', 'setRoutingRules', 'testRoutingUrl');
  const hasCleanup = has(prefs, 'getOrganizationSettings', 'setOrganizationCleanupPolicy');
  const [dialog, setDialog] = useState<'routing' | 'cleanup'>();
  const [importing, setImporting] = useState<ImportKind>();
  const canImport = has(env.importer, 'getImportSources', 'startImport', 'getImportProgress');
  const importRow = (kind: ImportKind, row: {title: string; description: string}, unavailable: string) => <PressableRow title={row.title} description={canImport ? row.description : unavailable} isDisabled={!canImport} onPress={() => setImporting(kind)} />;
  return (
    <Page title={t('General')}>
      <DefaultBrowserBanner env={env} />
      <Section title={t('Search & tabs')}>
        <Group>
          <SearchEngine env={env} />
          <NewTabMode env={env} />
          <ResetSearchRankingRow env={env} />
        </Group>
        {hasRouting || hasCleanup ? <Group>
          {hasRouting ? (
            <Row {...ROWS.linkRouting}>
              <button type="button" className="kit-button kit-button--secondary" onClick={() => setDialog('routing')}>
                {t('Manage')}
              </button>
            </Row>
          ) : null}
          {hasCleanup ? (
            <Row {...ROWS.tabCleanup}>
              <button type="button" className="kit-button kit-button--secondary" onClick={() => setDialog('cleanup')}>
                {t('Manage')}
              </button>
            </Row>
          ) : null}
        </Group> : null}
      </Section>
      <Section title={t('Browsing & media')}>
        <Group>
          <PrefSwitch env={env} row={ROWS.confirmQuit} get="getConfirmToQuitEnabled" set="setConfirmToQuitEnabled" failure={t('Could not update this setting.')} movesAtOnce />
          <PrefSwitch env={env} row={ROWS.menuBarItem} get="getMenuBarItemShown" set="setMenuBarItemShown" failure={t('Could not update this setting.')} movesAtOnce />
          {has(env.prefs, 'getDownloadSettings', 'setDownloadSettings') ? <DownloadRows env={env} /> : null}
          <ProfileSwitch env={env} row={ROWS.downloadNames} storageKey={DOWNLOAD_NAMES_KEY} failure={t('Could not update this setting.')} />
        </Group>
        {hasPip ? <Group>
          <PrefSwitch env={env} row={ROWS.autoPip} get="getAutoPipEnabled" set="setAutoPipEnabled" failure={t('Could not update Picture-in-Picture.')} loading={t('Loading Picture-in-Picture settings...')} />
          <PrefSwitch env={env} row={ROWS.liveCaption} get="getLiveCaptionEnabled" set="setLiveCaptionEnabled" failure={t('Could not update Live Caption.')} />
        </Group> : null}
      </Section>
      <Section title={t('Language')}>
        <Group>
          <LanguageRows env={env} />
        </Group>
      </Section>
      <Section id="Screenshots" title={t('Screenshots')}>
        <Group>
          <ProfileSwitch env={env} row={ROWS.screenshot} storageKey={SCREENSHOT_KEY} failure={t('Could not update Screenshot.')} absentIsOn unavailable={t('Screenshot settings are unavailable')} />
        </Group>
        <ScreenshotStyleRows env={env} />
      </Section>
      {has(env.prefs, 'listWebApps', 'openWebApp', 'uninstallWebApp') && (
        <Section title={t('Apps')}>
          <Suspense
            fallback={
              <Group>
                <AppLoadingRow />
              </Group>
            }>
            <AppsList env={env} />
          </Suspense>
        </Section>
      )}
      <Section title={t('Import')}>
        <Group>
          {importRow('bookmarks', ROWS.importBookmarks, t('Bookmark import is unavailable in this version of Aux.'))}
          {importRow('browser', ROWS.importBrowser, t('Browser import is unavailable in this version of Aux.'))}
          {has(prefs, 'openSetupWindow') ? <PressableRow {...ROWS.setupAgain} onPress={() => void call(prefs, 'openSetupWindow')} trailing={<ChevronRight size={16} strokeWidth={1.75} aria-hidden />} /> : null}
        </Group>
      </Section>
      <Section title={t('About Aux')}>
        <Group>
          <BrowserRow env={env} />
          <AutomaticUpdatesRow env={env} />
          <AgentCliUpdatesRow env={env} />
          <ServiceRow env={env} />
          <PressableRow {...ROWS.troubleshoot} onPress={() => env.open(TROUBLESHOOT_PAGE)} trailing={<ChevronRight size={16} strokeWidth={1.75} aria-hidden />} />
        </Group>
        <p className="settings-credit">
          {t('Copyright © 2026 Courson Digital LLC. All rights reserved.')}
          <br />
          {/* One sentence with two links, so a language may put them where its grammar wants them. */}
          {t('Aux is made possible by the {1} open source project and other {2}.')
            .split(/(\{[12]\})/)
            .map((part, index) =>
              part === '{1}' ? (
                <a key={index} href="https://www.chromium.org/chromium-projects/" target="_blank" rel="noreferrer">
                  {t('Chromium')}
                </a>
              ) : part === '{2}' ? (
                <a key={index} href="aux://credits/" onClick={event => (event.preventDefault(), env.open('aux://credits/'))}>
                  {t('open source software')}
                </a>
              ) : (
                part
              ),
            )}
        </p>
      </Section>
      {dialog === 'routing' ? (
        <Suspense fallback={null}>
          <RoutingDialog env={env} onClose={() => setDialog(undefined)} />
        </Suspense>
      ) : null}
      {dialog === 'cleanup' ? (
        <Suspense fallback={null}>
          <CleanupDialog env={env} onClose={() => setDialog(undefined)} />
        </Suspense>
      ) : null}
      {importing ? (
        <Suspense fallback={null}>
          <ImportDialog env={env} kind={importing} onClose={() => setImporting(undefined)} />
        </Suspense>
      ) : null}
    </Page>
  );
}

/** What General shows until its first data: section 7. */
export function GeneralPlaceholder() {
  return (
    <div className="settings-body" aria-busy>
      <Group isBorderless>
        <div className="settings-row" style={{minHeight: 60}}>
          <Skeleton width={40} height={40} radius="var(--aux-radius-lg)" />
          <Skeleton width={192} height={16} />
        </div>
      </Group>
      <Group>
        <div className="settings-row" style={{minHeight: 56, flexDirection: 'column', alignItems: 'flex-start', justifyContent: 'center', gap: 6}}>
          <Skeleton width={192} height={16} />
          <Skeleton width={256} height={10} />
        </div>
      </Group>
    </div>
  );
}
