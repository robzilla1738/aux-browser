// Settings → Experiments sub-pages (Live tab, Detect tools) and Memory → Import. The live tab binds a
// `webview` element to another tab with its `attachTab` (Aux's own route test, routes-onboarding.test.mjs).
import {RefreshCw} from 'lucide-react';
import {useEffect, useRef, useState, type KeyboardEvent, type PointerEvent, type ReactNode} from 'react';
import {type BrowserData, type Env} from '../env.ts';
import {BackLink, FullPage, Page, Section, Select, Spinner} from '../kit/Kit.tsx';
import {messageOf} from '../toasts.ts';
import {appTooltip, attachableTabs, detectSummary, type DetectedApps, type OpenTab} from './experimental.ts';
import {t} from '../../strings/t.ts';
import {isElementRtl} from '../../strings/dir.ts';

const BackToExperiments = ({env}: {env: Env}) => <BackLink label={t('Back to Experiments')} onPress={() => env.navigate('experiments')} />;

export function LiveTab({env}: {env: Env}) {
  const live = env.browser.tabs && env.browser.webview ? {tabs: env.browser.tabs, webview: env.browser.webview} : undefined;
  const [attached, setAttached] = useState<AttachedTab>();
  const [attachError, setAttachError] = useState<string>();
  const page = (
    <FullPage>
      <Page title={t('Live tab')} lead={<BackToExperiments env={env} />}>
        {live ? (
          <LiveTabSection tabs={live.tabs} attached={attached} error={attachError} onAttach={tab => (setAttachError(undefined), setAttached(tab))} />
        ) : (
          <p className="settings-live__note">{t('Only web tabs are listed; the tab in front and sleeping tabs are left out.')}</p>
        )}
      </Page>
    </FullPage>
  );
  if (!live) return page;
  // One tree whether or not a tab is attached, so the page column is not drawn again when the pane opens.
  return <TwoPanes left={page} right={attached ? <LiveTabPane tab={attached} webview={live.webview} onDetach={() => setAttached(undefined)} onError={message => (setAttached(undefined), setAttachError(message))} /> : undefined} />;
}

type AttachedTab = OpenTab & {id: number; url: string};
const LOADING = Symbol('loading');

/** The tab list, Refresh and Attach. The list follows tab changes by itself. */
function LiveTabSection({tabs, attached, error, onAttach}: {tabs: NonNullable<BrowserData['tabs']>; attached: AttachedTab | undefined; error: string | undefined; onAttach(tab: AttachedTab): void}) {
  const [listed, setListed] = useState<AttachedTab[] | typeof LOADING>(LOADING);
  const [chosen, setChosen] = useState<number>();
  const [refreshes, setRefreshes] = useState(0);
  useEffect(() => {
    return tabs.onChange(() => setRefreshes(count => count + 1));
  }, [tabs]);
  useEffect(() => {
    let isCurrent = true;
    // The list shown stays while it is read again: only the first read says it is loading.
    void Promise.all([tabs.list(), tabs.current()]).then(
      ([open, selfId]) => isCurrent && setListed(attachableTabs(open, selfId)),
      () => isCurrent && setListed([]),
    );
    return () => void (isCurrent = false);
  }, [tabs, refreshes]);
  const isLoading = listed === LOADING;
  const options = isLoading ? [] : listed.map(tab => ({value: tab.id, label: tab.title || tab.url}));
  const chosenTab = isLoading ? undefined : listed.find(tab => tab.id === chosen);
  return (
    <Section title={t('Live tab')} hidesHeading>
      <div className="settings-live__controls">
        <span className="settings-live__select" data-settings-field={t('Tab to attach')}>
          <Select label={t('Tab to attach')} value={attached?.id ?? chosenTab?.id} options={options} placeholder={isLoading ? t('Loading tabs…') : t('Choose a tab')} isSmall isDisabled={attached !== undefined || isLoading} onChange={setChosen} />
        </span>
        <button type="button" className="kit-button kit-button--outline kit-button--sm" onClick={() => setRefreshes(count => count + 1)}>
          <RefreshCw size={14} strokeWidth={1.75} aria-hidden />
          {t('Refresh')}
        </button>
        <button type="button" className="kit-button kit-button--default kit-button--sm" disabled={!chosenTab || attached !== undefined} onClick={() => chosenTab && onAttach(chosenTab)}>
          {t('Attach')}
        </button>
      </div>
      <p className="settings-live__note">{t('Only web tabs are listed; the tab in front and sleeping tabs are left out.')}</p>
      {error ? (
        <p className="settings-live__error" role="alert">
          {error}
        </p>
      ) : null}
    </Section>
  );
}

/** The attached tab: its title and address, Detach, and the webview showing it. */
function LiveTabPane({tab, webview, onDetach, onError}: {tab: AttachedTab; webview: NonNullable<BrowserData['webview']>; onDetach(): void; onError(message: string): void}) {
  const host = useRef<HTMLDivElement>(null);
  const reportError = useRef(onError);
  reportError.current = onError;
  useEffect(() => {
    const view = webview();
    view.setAttribute('aria-label', t('Live tab content'));
    host.current!.append(view);
    let isShown = true;
    view.attachTab(tab.id).catch((error: unknown) => isShown && reportError.current(messageOf(error) || t('Could not attach the tab.')));
    return () => ((isShown = false), view.remove());
  }, [tab.id, webview]);
  return (
    <section className="settings-live__pane" aria-label={t('Attached tab')}>
      <header className="settings-live__header">
        <span className="settings-live__heading">
          <span className="settings-live__title">{tab.title || tab.url}</span>
          <span className="settings-live__address">{tab.url}</span>
        </span>
        <button type="button" className="kit-button kit-button--outline kit-button--sm" onClick={onDetach}>
          {t('Detach')}
        </button>
      </header>
      <div className="settings-live__view" ref={host} />
    </section>
  );
}

const MIN_LEFT = 360;
const MIN_RIGHT = 320;
const STEP = 24;

/** The page column and the attached tab side by side, the line between them dragged or moved with the arrow keys; the column alone while nothing is attached. */
function TwoPanes({left, right}: {left: ReactNode; right: ReactNode | undefined}) {
  const frame = useRef<HTMLDivElement>(null);
  const [share, setShare] = useState(0.5);
  const clamp = (next: number) => {
    const width = frame.current?.clientWidth ?? 0;
    if (width <= MIN_LEFT + MIN_RIGHT) return 0.5;
    return Math.min(1 - MIN_RIGHT / width, Math.max(MIN_LEFT / width, next));
  };
  const drag = (event: PointerEvent<HTMLDivElement>) => {
    if (event.buttons !== 1 || !frame.current) return;
    const box = frame.current.getBoundingClientRect();
    const offset = isElementRtl(frame.current) ? box.right - event.clientX : event.clientX - box.left;
    setShare(clamp(offset / box.width));
  };
  const move = (event: KeyboardEvent<HTMLDivElement>) => {
    const width = frame.current?.clientWidth || 1;
    const sign = isElementRtl(frame.current) ? -1 : 1;
    const by = (event.key === 'ArrowLeft' ? -STEP : event.key === 'ArrowRight' ? STEP : 0) * sign;
    if (!by) return;
    event.preventDefault();
    setShare(current => clamp(current + by / width));
  };
  return (
    <div className="settings-live" ref={frame} style={{gridTemplateColumns: right ? `${share * 100}% 1px 1fr` : '1fr'}}>
      <div className="settings-live__left">{left}</div>
      {right ? (
      <div
        className="settings-live__divider"
        role="separator"
        aria-orientation="vertical"
        aria-label={t('Resize panes')}
        aria-valuenow={Math.round(share * 100)}
        aria-valuemin={0}
        aria-valuemax={100}
        tabIndex={0}
        onPointerDown={event => event.currentTarget.setPointerCapture(event.pointerId)}
        onPointerMove={drag}
        onKeyDown={move}
      />
      ) : null}
      {right}
    </div>
  );
}

export function DetectTools({env}: {env: Env}) {
  const [found, setFound] = useState<DetectedApps | {error: string}>();
  useEffect(() => void env.daemon.query('onboarding.analyzeUserApps', {}).then(reply => setFound(reply as DetectedApps), error => setFound({error: messageOf(error) || t('Could not detect tools.')})), [env]);
  return (
    <FullPage>
      <Page title={t('Detect tools')} lead={<BackToExperiments env={env} />}>
        {!found ? (
          <Spinner />
        ) : 'error' in found ? (
          <p className="settings-alert" role="alert">
            {found.error}
          </p>
        ) : (
          <div>
            <p className="settings-detect__summary">{detectSummary(found)}</p>
            <ul className="settings-detect">
              {found.apps.map(app => (
                <li key={app.host} title={appTooltip(app)}>
                  <img src={env.favicon(`https://${app.host}`, 96)} alt="" width={64} height={64} />
                  <span>{app.host}</span>
                </li>
              ))}
            </ul>
          </div>
        )}
      </Page>
    </FullPage>
  );
}

/** Memory → Import: a placeholder today; importing memory is done in setup (settings-memory-import.md). */
export function MemoryImport() {
  return <p className="settings-placeholder-words">{t('Import memory')}</p>;
}
