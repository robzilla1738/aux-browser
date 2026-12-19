import {t} from '../strings/t.ts';
export {TROUBLESHOOT_PAGE} from './routes.ts';
export const DIAGNOSTIC_DRAFT = 'aux.diagnostic-draft.v1';
export const PLAYBOOK_VERSION = 1;

type AgentRoute = {provider: string; modelId: string};
type ServiceState = 'ready' | 'starting' | 'unreachable';
type ProviderState = 'available' | 'missing-cli' | 'unavailable';
export type DiagnosticInput = {
  version: string;
  system: string;
  service: unknown;
  model?: AgentRoute;
  cliState?: string;
  available?: boolean;
  remote?: string;
};

const object = (value: unknown): Record<string, unknown> => value && typeof value === 'object' ? value as Record<string, unknown> : {};
// Only build versions and catalog identifiers are displayed. An error message, bundled command path, or
// provider diagnostic payload can contain credentials and does not belong in a support report.
const versionOf = (value: unknown) => typeof value === 'string' && /^\d+(?:\.\d+){1,3}(?:[-+][\w.]{1,24}| \(\d{1,12}\))?$/.test(value) ? value : '';
const idOf = (value: unknown) => typeof value === 'string' && /^[\w.:-]+(?:\/[\w.:-]+)*$/.test(value) && value.length <= 100 ? value : '';
const serviceStates: Record<ServiceState, () => string> = {ready: () => t('Ready'), starting: () => t('Starting'), unreachable: () => t('Unavailable')};
const providerStates: Record<ProviderState, () => string> = {available: () => t('Available'), 'missing-cli': () => t('CLI missing'), unavailable: () => t('Unavailable')};
const remoteStates = {
  connected: () => t('Connected'), disabled: () => t('Off'), connecting: () => t('Connecting…'), errored: () => t('Disconnected'),
} as const;
const isRemoteState = (value: string | undefined): value is keyof typeof remoteStates =>
  !!value && Object.hasOwn(remoteStates, value);

export function diagnosticReport(input: DiagnosticInput) {
  const health = object(input.service);
  const daemonVersion = versionOf(health.version);
  const service: ServiceState = health.service === 'aux-daemon' && daemonVersion ?
    health.ready === true ? 'ready' : 'starting' : 'unreachable';
  const selected = idOf(input.model?.provider);
  const availability: ProviderState | undefined = !selected || input.available === undefined ? undefined :
    input.available ? 'available' : input.cliState === 'not-installed' ? 'missing-cli' : 'unavailable';
  const remote = isRemoteState(input.remote) ? input.remote : undefined;
  const next = service === 'unreachable' ? t('Open Aux again. Run aux status if the background service still does not answer.') :
    service === 'starting' ? t('Wait for the background service to finish starting, then refresh this report.') :
    availability === 'missing-cli' ? t('Install or update this provider’s CLI, then check the connection in Settings → Models.') :
    availability === 'unavailable' ? t('Check the selected provider in Settings → Models and confirm its model is available.') :
    remote === 'errored' ? t('Check the network and Remote Control settings on the paired Mac.') :
    t('Describe what happened and which action you tried.');
  const facts = [
    [t('Aux diagnostic report'), versionOf(input.version) || t('Unknown build')].join(' · '),
    versionOf(input.system) && `macOS ${versionOf(input.system)}`,
    [t('Background service'), serviceStates[service](), service !== 'unreachable' && daemonVersion].filter(Boolean).join(' · '),
    selected && [t('Default model'), selected, idOf(input.model?.modelId), availability && providerStates[availability]()].filter(Boolean).join(' · '),
    remote && [t('Remote Control'), remoteStates[remote]()].join(' · '),
  ].filter(Boolean);
  return [...facts, '', next, t('Aux troubleshooting v{1}', PLAYBOOK_VERSION)].join('\n');
}

export function diagnosticDraft(storage: Storage, id: string, accountId: number, now: number) {
  if (!/^[a-f0-9-]{36}$/.test(id)) return undefined;
  let saved;
  try {
    saved = object(JSON.parse(storage.getItem(`${DIAGNOSTIC_DRAFT}.${id}`) ?? 'null'));
  } catch {
    return undefined;
  }
  if (saved.accountId !== accountId || typeof saved.at !== 'number' || saved.at > now || now - saved.at > 60 * 60 * 1000 ||
      typeof saved.text !== 'string' || !saved.text.trim() || saved.text.length > 4_000) return undefined;
  return saved.text;
}
