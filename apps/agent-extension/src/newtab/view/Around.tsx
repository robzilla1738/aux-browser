import {AttachmentChip} from '../../chat/view/AttachmentChip.tsx';
import type {Bridge} from '../../platform/bridge.ts';
import type {Attachment} from '../../chat/messages.ts';
import {ArrowUp, Globe, LogIn, Terminal, X} from 'lucide-react';
import {useEffect, useLayoutEffect, useRef, useState} from 'react';
import type {Daemon} from '../../platform/daemon.ts';
import type {Subscribe} from '../../platform/event-bus.ts';
import type {Binding, BrowserBinding} from '../../platform/binding.ts';
import {Spinner} from '../../settings/kit/Kit.tsx';
import {messageOf, type Toaster} from '../../settings/toasts.ts';
import {noModelPointer} from '../../chat/composer/no-model.ts';
import {NEW_TAB_AUTOMATE_ROUTINES, NEW_TAB_SET_UP_MEMORY} from '../../../../daemon/src/prompts/starters.ts';
import {ACCOUNT_RETRY_MS, actionAddress, agentLine, BANNER_DELAY_MS, BANNER_KEY, CHIPS_HIDDEN_KEY, FOR_GOOD, isSigningRefusal, isVideo, needsFetch, NUDGE_KEYS, nudgeToShow, showsBanner, type ChangelogEntry, type StoredBanner} from '../page-rules.ts';
import type {Drawn} from './Results.tsx';
import {t} from '../../strings/t.ts';
import {auxAddress} from '../../platform/pages.ts';

export type Storage = {getItem(key: string): string | null; setItem(key: string, value: string): void};
export type DefaultBrowser = {isDefault: boolean; canSet: boolean; policyDisabled: boolean};
/** What the parts around the omnibox need from the page. */
export type Around = {
  loadDaemon(): Promise<Daemon>;
  /** A GET from the Aux service, with no session (platform/service.ts). */
  fetchService(path: string): Promise<unknown>;
  storage: Storage;
  toaster: Toaster;
  manifestVersion: string;
  now(): number;
  /** chrome.auxBrowserPreferences, as far as New Tab uses it; a call is absent where the browser lacks it. */
  prefs: {
    getOrganizationSnapshot?(): Promise<{spaceId?: string}>;
    onOrganizationSyncChanged?: {addListener(fn: () => void): void; removeListener(fn: () => void): void};
    getDefaultBrowserState?(): Promise<DefaultBrowser>; setAsDefaultBrowser?(): Promise<unknown>; getBrowserVersion?(): Promise<string>; retryDaemon?(): Promise<unknown>};
  open(address: string): void;
  /** The browser's commands over the daemon: the open tabs `@` offers and the folder picker. */
  bridge?: Bridge;
  /** Puts a prompt in the field and switches to Aux. */
  ask(prompt: string): void;
  /** This tab's browser binding for a new chat, where the browser can give one. */
  browserBinding?(binding: Binding): Promise<BrowserBinding | undefined>;
  /** Event-bus subscriber for live model/settings updates in Ask mode; defaults to lazy `eventBus(daemon)`. */
  subscribe?: Subscribe;
  onDrawn?: Drawn;
};

/** The daemon's account for this profile, asked for every two seconds until it answers. */
export function useAccount(around: Around): {accountId: number | undefined; waitedMs: number; isSigningRefused: boolean; retry(): void} {
  const [accountId, setAccountId] = useState<number>();
  const [started, setStarted] = useState(around.now);
  const [waitedMs, setWaitedMs] = useState(0);
  const [isSigningRefused, setRefused] = useState(false);
  useEffect(() => {
    if (accountId !== undefined) return;
    let isCurrent = true;
    let timer: ReturnType<typeof setTimeout>;
    const attempt = async () => {
      try {
        const {accountId: found} = await (await around.loadDaemon()).binding();
        if (isCurrent) setAccountId(found);
      } catch (error) {
        if (!isCurrent) return;
        setRefused(isSigningRefusal(error));
        setWaitedMs(around.now() - started);
        timer = setTimeout(attempt, ACCOUNT_RETRY_MS);
      }
    };
    void attempt();
    const tick = setInterval(() => setWaitedMs(around.now() - started), 500);
    return () => {
      isCurrent = false;
      clearTimeout(timer);
      clearInterval(tick);
    };
  }, [accountId, started]);
  return {
    accountId,
    waitedMs,
    isSigningRefused,
    retry() {
      void around.prefs.retryDaemon?.().catch(() => {});
      setRefused(false);
      setWaitedMs(0);
      setStarted(around.now());
    },
  };
}

export const CHIPS: {title: string; tooltip: string; prompt?: string; opens?: string}[] = [
  {title: t('Set up memory'), tooltip: t('Let Aux use your context to learn what helps and anticipate work with fewer prompts.'), prompt: NEW_TAB_SET_UP_MEMORY},
  {title: t('Automate routines'), tooltip: t('Ask Aux to review recent activity for repeat tasks that could become routines.'), prompt: NEW_TAB_AUTOMATE_ROUTINES},
  {title: t('Customize Aux'), tooltip: t('Set up your own skills, memory, shortcuts, and other Aux preferences.'), opens: 'plugins/skills'},
];

export function Chips({around, account}: {around: Around; account: ReturnType<typeof useAccount>}) {
  const [isHidden, setHidden] = useState(() => around.storage.getItem(CHIPS_HIDDEN_KEY) === '1');
  around.onDrawn?.('chips');
  const line = agentLine({hasAccount: account.accountId !== undefined, waitedMs: account.waitedMs, isSigningRefused: account.isSigningRefused});
  // Use the translated labels as the intrinsic widths so the chips wrap on
  // exactly the same lines while the account is connecting.
  if (line === 'nothing') return isHidden ? null : (
    <div className="nt-chip-row" aria-hidden>
      {CHIPS.map(chip => <span key={chip.title} className="nt-chip kit-skeleton">{chip.title}</span>)}
      <span className="nt-chip nt-chip--hide" />
    </div>
  );
  if (line === 'preparing')
    return (
      <p className="nt-status" role="status">
        {t('Getting your agent ready…')}
      </p>
    );
  if (line === 'failed')
    return (
      <p className="nt-status" role="alert">
        {t('Your agent couldn’t start.')}
        <button type="button" onClick={account.retry}>
          {t('Try again')}
        </button>
      </p>
    );
  if (isHidden) return null;
  return (
    <div className="nt-chip-row">
      {CHIPS.filter(chip => chip.prompt || chip.opens).map(chip => (
        <button key={chip.title} type="button" className="nt-chip" title={chip.tooltip} onClick={() => (chip.prompt ? around.ask(chip.prompt) : around.open(auxAddress(`/u/${account.accountId}/settings/${chip.opens}`)))}>
          {chip.title}
        </button>
      ))}
      <button type="button" className="nt-chip nt-chip--hide" aria-label={t('Hide suggestions')} title={t('Hide suggestions')} onClick={() => (around.storage.setItem(CHIPS_HIDDEN_KEY, '1'), setHidden(true))}>
        <X size={14} strokeWidth={1.75} aria-hidden />
      </button>
    </div>
  );
}

export function Nudges({around, accountId, paused, onResumed}: {around: Around; accountId: number; paused: boolean; onResumed(): void}) {
  const pauseKey = 'nudge.account.' + accountId;
  const [hiddenUntil, setHiddenUntil] = useState(() => Number(around.storage.getItem(pauseKey)) || 0);
  // Share the badge's initial account read. Only a paused New Tab needs
  // to listen for the sign-in that retires its notice.
  useEffect(() => {
    if (!paused) return;
    let live = true, stop: (() => void) | undefined;
    void around.loadDaemon().then(async daemon => {
      const refresh = () => void daemon.query('accounts.get', {accountId}).then(value => {
        const row = value as {mode?: string; authStatus?: string} | null;
        if (!live || !row || row.authStatus === 'paused') return;
        around.storage.setItem(pauseKey, '0');
        setHiddenUntil(0);
        onResumed();
      }, () => {});
      const listen = around.subscribe ?? (typeof daemon.socketAddress === 'function' ?
        (await import('../../platform/event-bus.ts')).eventBus(daemon) : undefined);
      if (live) stop = listen?.(['account:updated'], event => {
        if (event.data.accountId === accountId) refresh();
      }, undefined, refresh);
    }).catch(() => {});
    return () => { live = false; stop?.(); };
  }, [paused, accountId]);
  const until = (key: string) => Number(around.storage.getItem(key)) || 0;
  const [dismissed, setDismissed] = useState({codingAgent: until(NUDGE_KEYS.codingAgent), defaultBrowser: until(NUDGE_KEYS.defaultBrowser)});
  const [settings, setSettings] = useState<{isLoaded: boolean; provider?: string}>({isLoaded: false});
  const [browser, setBrowser] = useState<DefaultBrowser>();
  const [ready, setReady] = useState(false);
  const [isSetting, setSetting] = useState(false);
  around.onDrawn?.('nudges');
  const readBrowser = () => around.prefs.getDefaultBrowserState?.().then(state => (setBrowser(state), state), () => undefined);
  // macOS asks "Use Aux or keep the other?" in a dialog of its own, and the browser's call returns before it is answered.
  // So the answer is read when the window has the person back: Aux the default hides the nudge, and "Keep" puts it away
  // for good, as its close button does. A change made in System Settings is seen the same way.
  const asked = useRef(false);
  useEffect(() => {
    const back = async () => {
      if (document.visibilityState !== 'visible') return;
      const state = await readBrowser();
      if (!asked.current) return;
      asked.current = false;
      setSetting(false);
      if (state && !state.isDefault) dismiss('defaultBrowser', FOR_GOOD);
    };
    window.addEventListener('focus', back);
    document.addEventListener('visibilitychange', back);
    return () => (window.removeEventListener('focus', back), document.removeEventListener('visibilitychange', back));
  });
  useEffect(() => {
    const browserRead = readBrowser();
    const settingsRead = around
      .loadDaemon()
      .then(daemon => daemon.query('settings.getAll', {accountId}))
      .then(all => {
        const provider = (all as {defaultModel?: {provider?: string}}).defaultModel?.provider;
        setSettings({isLoaded: true, ...(provider === undefined ? {} : {provider})});
      }, () => {});
    void Promise.all([browserRead, settingsRead]).then(() => setReady(true));
  }, [accountId]);
  const dismiss = (which: 'codingAgent' | 'defaultBrowser', untilWhen: number) => {
    around.storage.setItem(NUDGE_KEYS[which], String(untilWhen));
    setDismissed({...dismissed, [which]: untilWhen});
  };
  const nudge = nudgeToShow({now: around.now(), codingAgentDismissedUntil: dismissed.codingAgent, defaultBrowserDismissedUntil: dismissed.defaultBrowser, areSettingsLoaded: settings.isLoaded, defaultProvider: settings.provider, defaultBrowser: browser});
  const showPaused = paused && hiddenUntil <= around.now();
  useLayoutEffect(() => {
    if (!ready && !nudge && !showPaused) return;
    document.documentElement.style.removeProperty('--aux-nt-first-notice');
    const notices = document.getElementById('nt-nudges');
    if (!notices || document.documentElement.hasAttribute('data-new-tab-incognito')) return;
    try {
      localStorage.setItem('aux.new-tab.notice-size.v1', JSON.stringify([window.innerWidth, notices.clientHeight]));
    } catch { /* The next page can still measure its own notice. */ }
  }, [ready, nudge, showPaused]);
  if (showPaused) return (
    <div className="nt-nudge nt-nudge--card" role="status">
      <span className="nt-nudge__tile" aria-hidden><LogIn size={14} strokeWidth={1.75} /></span>
      <span className="nt-nudge__text">
        <span>{t('Your Aux account is paused')}</span>
        <span>{t('Sign in on this Mac to reconnect your devices and resume sync.')}</span>
      </span>
      <button type="button" className="kit-button kit-button--outline" onClick={() => around.open(auxAddress(`/u/${accountId}/settings/account`))}>
        {t('Account')}
      </button>
      <button type="button" className="kit-button kit-button--ghost kit-button--icon" aria-label={t('Dismiss')} onClick={() => {
        const next = around.now() + 24 * 60 * 60 * 1000;
        around.storage.setItem(pauseKey, String(next));
        setHiddenUntil(next);
      }}><X size={16} strokeWidth={1.75} aria-hidden /></button>
    </div>
  );
  if (nudge === 'coding-agent')
    return (
      <div className="nt-nudge nt-nudge--card">
        <span className="nt-nudge__tile" aria-hidden>
          <Terminal size={14} strokeWidth={1.75} />
        </span>
        <span className="nt-nudge__text">
          <span>{t('Connect your agents')}</span>
          <span>{t('Use Aux’s browsing agent from Codex, Claude and more.')}</span>
        </span>
        <button type="button" className="kit-button kit-button--outline" onClick={() => (dismiss('codingAgent', FOR_GOOD), around.open(auxAddress(`/u/${accountId}/settings/developers`)))}>
          {t('Connect')}
        </button>
        <button type="button" className="kit-button kit-button--ghost kit-button--icon" aria-label={t('Dismiss')} onClick={() => dismiss('codingAgent', FOR_GOOD)}>
          <X size={16} strokeWidth={1.75} aria-hidden />
        </button>
      </div>
    );
  if (nudge === 'default-browser')
    return (
      <div className="nt-nudge nt-nudge--card">
        <span className="nt-nudge__tile" aria-hidden>
          <Globe size={14} strokeWidth={1.75} />
        </span>
        <span className="nt-nudge__text">
          <span>{t('Aux works best as your default browser')}</span>
          <span>{t('Links you open in other apps come straight here.')}</span>
        </span>
        <button
          type="button"
          className="kit-button kit-button--outline"
          disabled={!browser?.canSet || isSetting}
          onClick={async () => {
            setSetting(true);
            try {
              await around.prefs.setAsDefaultBrowser?.();
              // Already the default by the time the call answers (no dialog was needed): nothing is left to wait for.
              if ((await readBrowser())?.isDefault) setSetting(false);
              else asked.current = true;
            } catch (error) {
              setSetting(false);
              around.toaster.show({kind: 'error', title: messageOf(error) || t('Could not set Aux as the default browser.')});
            }
          }}
        >
          {isSetting ? <Spinner /> : null}
          {t('Set as default')}
        </button>
        <button type="button" className="kit-button kit-button--ghost kit-button--icon" aria-label={t('Close')} onClick={() => dismiss('defaultBrowser', FOR_GOOD)}>
          <X size={16} strokeWidth={1.75} aria-hidden />
        </button>
      </div>
    );
  return null;
}

export function UpdateBanner({around, accountId}: {around: Around; accountId: number}) {
  const read = (): StoredBanner | undefined => {
    try { return JSON.parse(around.storage.getItem(BANNER_KEY) ?? 'null') ?? undefined; }
    catch { return undefined; }
  };
  const [stored, setStored] = useState(read);
  const [browserVersion, setBrowserVersion] = useState<string>();
  const [isDue, setDue] = useState(false);
  around.onDrawn?.('banner');
  const keep = (next: StoredBanner) => (around.storage.setItem(BANNER_KEY, JSON.stringify(next)), setStored(next));
  useEffect(() => {
    const timer = setTimeout(() => setDue(true), BANNER_DELAY_MS);
    void around.prefs.getBrowserVersion?.().then(setBrowserVersion, () => {});
    const previous = read();
    if (needsFetch(previous, around.now())) {
      // Reserve this attempt before fetching so opening several tabs also shares the failure backoff.
      keep({...previous, requestedAt: around.now()});
      void around.fetchService('/api/v1/changelog/changelog')
        .then(result => {
          const latest = read();
          if (latest && Array.isArray(result)) keep({...latest, changelog: result[0] as ChangelogEntry | undefined});
        }, () => {});
    }
    return () => clearTimeout(timer);
  }, []);
  const entry = stored?.changelog;
  if (!isDue || !entry || !showsBanner(entry, {browserVersion, manifestVersion: around.manifestVersion, now: around.now(), dismissedVersion: stored.dismissedVersion})) return null;
  const dismiss = () => keep({...stored, dismissedVersion: entry.version});
  return (
    <aside className="nt-banner" aria-label={entry.content.title}>
      {entry.coverImage ? isVideo(entry.coverImage) ? <video className="nt-banner__cover" src={entry.coverImage} muted loop autoPlay playsInline /> : <img className="nt-banner__cover" src={entry.coverImage} alt="" loading="lazy" /> : null}
      <button type="button" className="kit-button kit-button--secondary kit-button--icon-xs kit-button--pill nt-banner__dismiss" aria-label={t('Dismiss update banner')} onClick={dismiss}>
        <X size={14} strokeWidth={1.75} aria-hidden />
      </button>
      <div className="nt-banner__body">
        <h2>{entry.content.title}</h2>
        <p>{entry.content.description}</p>
      </div>
      {entry.content.action ? (
        <div className="nt-banner__action">
          <button type="button" className="kit-button kit-button--secondary" onClick={() => (dismiss(), around.open(actionAddress(entry, accountId, auxAddress('/u/{accountId}/settings'))))}>
            {entry.content.action}
          </button>
        </div>
      ) : null}
    </aside>
  );
}

export function AskPanel({isOpen, isUnavailable = false, hasNoModel = false, attachments, onRemove}: {isOpen: boolean; isUnavailable?: boolean; hasNoModel?: boolean; attachments: readonly Attachment[]; onRemove(id: string): void}) {
  return (
    <div className="nt-ask" data-open={isOpen} inert={!isOpen}>
      <div className="nt-ask__inside">
        {isUnavailable ? (
          <p className="nt-ask__status" role="status">
            {t('Profile disconnected — AI options unavailable')}
          </p>
        ) : hasNoModel ? (
          <p className="nt-ask__status" role="status">
            {noModelPointer()}
          </p>
        ) : null}
        {attachments.length ? (
          <ul className="composer-attachments nt-ask__attachments">
            {attachments.map(attachment => (
              <li key={attachment.id}>
                <AttachmentChip attachment={attachment} onRemove={() => onRemove(attachment.id)} />
              </li>
            ))}
          </ul>
        ) : null}
      </div>
    </div>
  );
}

/** Send, at the line's end before the mode switch: there while there is something to send (words typed in Aux mode, or an
 * attachment) and while it is being sent; with nothing to send it takes no room, and it comes and goes over the mode's time. */
export function SendSlot({isShown, canSend, isSending, onSend, label = t('Send')}: {label?: string; isShown: boolean; canSend: boolean; isSending: boolean; onSend(): void}) {
  return (
    <span className="nt-send" data-shown={isShown} inert={!isShown}>
      <button type="button" className="kit-button kit-button--default kit-button--icon-sm kit-button--pill" aria-label={label} aria-busy={isSending || undefined} disabled={!canSend || isSending} onPointerDown={event => event.preventDefault()} onClick={onSend}>
        {isSending ? <Spinner /> : <ArrowUp size={21} strokeWidth={2.15} aria-hidden />}
      </button>
    </span>
  );
}

export const INCOGNITO_EXPLAINER =
  t('Incognito keeps temporary chats out of your chat list. Aux has no access to your saved memories or browsing history here. Websites can still see your activity.');
