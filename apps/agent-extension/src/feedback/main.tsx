import '../tokens/tokens.css';
import '../kit/kit.css';
import './feedback.css';
import {createRoot} from 'react-dom/client';
import type {AuxChrome} from '../platform/chrome.ts';
import type {Daemon} from '../platform/daemon.ts';
import {DAEMON_ORIGIN} from '../platform/daemon-address.ts';
import {sendFeedback} from '../platform/service.ts';
import {t} from '../strings/t.ts';
import {applyDocumentDirection} from '../strings/dir.ts';
import {Feedback, type Diagnostics} from './Feedback.tsx';
import {accountSession} from '../platform/account-session.ts';
import {DiagnosticsPage, type Review} from './DiagnosticsPage.tsx';
import {DIAGNOSTIC_DRAFT, TROUBLESHOOT_PAGE, diagnosticReport} from './diagnostics.ts';
import {FEEDBACK_PAGE, offerFeedback} from '../chat/frame/feedback.ts';

declare const chrome: Pick<AuxChrome, 'auxAccount' | 'storage'> & {
  auxBrowserPreferences?: Partial<AuxChrome['auxBrowserPreferences']> & {getBrowserVersion?(): Promise<string>};
  extension?: {inIncognitoContext?: boolean};
  tabs?: {getCurrent(): Promise<{id?: number} | undefined>; remove(tabId: number): Promise<void>};
};

applyDocumentDirection();

// The daemon's client is loaded when a report is sent, not with the form.
let daemon: Promise<Daemon> | undefined;
const loadDaemon = () => (daemon ??= import('../platform/daemon.ts').then(({createDaemon}) => createDaemon(chrome)));

const userAgentData = (navigator as Navigator & {userAgentData?: {getHighEntropyValues(keys: string[]): Promise<{platformVersion?: string}>}}).userAgentData;

async function readDiagnostics(): Promise<Diagnostics> {
  const [version, system] = await Promise.all([
    chrome.auxBrowserPreferences?.getBrowserVersion?.().catch(() => undefined),
    userAgentData?.getHighEntropyValues(['platformVersion']).then(value => value.platformVersion, () => undefined),
  ]);
  return {version: version ?? '', system: system?.replace(/\.0$/, '') ?? ''};
}

/** How long the report waits for the daemon's details: a daemon slower than this is the finding, and the report says what it has. */
const DETAILS_WAIT_MS = 5_000;

async function readReport(): Promise<Review> {
  const [build, service] = await Promise.all([readDiagnostics(), fetch(`${DAEMON_ORIGIN}/health`, {
    signal: AbortSignal.timeout(2_000), redirect: 'error', credentials: 'omit', cache: 'no-store',
  }).then(reply => reply.ok ? reply.json() : undefined).catch(() => undefined)]);
  const base = { ...build, service };
  if (service?.service !== 'aux-daemon' || service.ready !== true || chrome.extension?.inIncognitoContext)
    return {report: diagnosticReport(base)};
  const details = readDetails(base);
  const late = new Promise<Review>(resolve => setTimeout(() => resolve({report: diagnosticReport(base)}), DETAILS_WAIT_MS));
  return Promise.race([details, late]);
}

async function readDetails(base: Parameters<typeof diagnosticReport>[0]): Promise<Review> {
  const client = await loadDaemon();
  const binding = await client.binding().catch(() => undefined);
  if (!binding) return {report: diagnosticReport(base)};
  const scope = {accountId: binding.accountId};
  const query = (name: string) => client.query(name, scope).catch(() => undefined);
  type Model = {provider: string; modelId: string};
  const [settings, models, cli, remote] = await Promise.all([
    query('settings.getAll') as Promise<{defaultModel?: Model} | undefined>,
    query('models.listAvailable') as Promise<{provider: string; id: string}[] | undefined>,
    query('models.providerCliStatus') as Promise<{rows?: Record<string, {state?: string}>} | undefined>,
    query('remoteControl.status') as Promise<{status?: string} | undefined>,
  ]);
  const model = settings?.defaultModel;
  return {accountId: binding.accountId, report: diagnosticReport({...base, model, cliState: model && cli?.rows?.[model.provider]?.state,
    available: model && Array.isArray(models) ? models.some(row => row.provider === model.provider && row.id === model.modelId) : undefined,
    remote: remote?.status})};
}

function openDraft(text: string, accountId: number) {
  const id = crypto.randomUUID();
  sessionStorage.setItem(`${DIAGNOSTIC_DRAFT}.${id}`, JSON.stringify({accountId, at: Date.now(), text}));
  location.assign(`aux-app.html#/u/${accountId}/tasks/new?diagnostics=${id}`);
}

async function closeTab() {
  const tab = await chrome.tabs?.getCurrent();
  if (tab?.id === undefined) {
    window.close();
    return;
  }
  await chrome.tabs?.remove(tab.id);
}

const troubleshooting = new URLSearchParams(location.search).get('diagnostics') === '1';
document.title = troubleshooting ? t('Troubleshoot Aux') : t('Submit feedback');
document.documentElement.lang = navigator.language;
const root = createRoot(document.getElementById('root')!);
root.render(troubleshooting ? <DiagnosticsPage read={readReport} openDraft={openDraft}
  openFeedback={text => offerFeedback(localStorage, text, () => location.assign(FEEDBACK_PAGE))}
  copy={text => navigator.clipboard.writeText(text)} /> :
  <Feedback storage={localStorage} readDiagnostics={readDiagnostics} send={async form => sendFeedback(form, await accountSession(loadDaemon))} close={closeTab}
    troubleshoot={() => location.assign(TROUBLESHOOT_PAGE)} />);
