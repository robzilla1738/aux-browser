// Settings › Developers › Remote Control: Active Tailscale Serve (1-click private HTTPS)
// and Multi-Route Auto-Failover (LAN -> Tailscale -> Relay probing + always-on learning).
// Zero clutter: hidden when Remote Control is off, and Tailscale row hides completely when CLI is absent.
import {RefreshCw} from 'lucide-react';
import {useCallback, useEffect, useState} from 'react';
import {t} from '../../strings/t.ts';
import type {Env} from '../env.ts';
import {Row, Select, Spinner, Switch} from '../kit/Kit.tsx';
import {messageOf} from '../toasts.ts';

export interface TailscaleServeStatus {
  installed: boolean;
  binaryPath?: string;
  backendState: string | null;
  running: boolean;
  dnsName?: string;
  tailscaleIPs: string[];
  magicDnsSuffix?: string;
  capMap: {https: boolean; serve: boolean; funnel: boolean; rawKeys: string[]};
  serve: {active: boolean; url?: string; httpsPort?: number; localPort?: number; routes: {port: number; url: string; target: string}[]};
  error?: string;
}

export type RouteKind = 'lan' | 'tailscale' | 'relay';
export type RoutePreference = 'auto' | RouteKind;

export interface RouteStatus {
  activeRoute: RouteKind | 'none';
  order: RouteKind[];
  alwaysOn: boolean;
  preferredRoute: RoutePreference;
  learnedRoute?: RouteKind;
  routes: {route: RouteKind; available: boolean; reachable: boolean; latencyMs?: number; endpoint?: string; lastCheckedAt?: string; error?: string}[];
  failoverCount: number;
  lastFailoverAt?: string;
  tailscaleServeUrl?: string;
}

const ROUTE_LABELS: Record<RouteKind, () => string> = {
  lan: () => t('LAN'),
  tailscale: () => t('Tailscale'),
  relay: () => t('Relay'),
};

export function RemoteRouteControls({env, isRemoteOn}: {env: Env; isRemoteOn: boolean}) {
  const {daemon, toaster} = env;
  const [tailscale, setTailscale] = useState<TailscaleServeStatus>();
  const [routes, setRoutes] = useState<RouteStatus>();
  const [isTogglingServe, setTogglingServe] = useState(false);
  const [isProbing, setProbing] = useState(false);
  const [isSavingPolicy, setSavingPolicy] = useState(false);

  const load = useCallback(async () => {
    try {
      const {accountId} = await daemon.binding();
      const [ts, rt] = await Promise.all([
        daemon.query('remoteControl.tailscaleStatus', {accountId}).catch(() => undefined) as Promise<TailscaleServeStatus | undefined>,
        daemon.query('remoteControl.routeStatus', {accountId}).catch(() => undefined) as Promise<RouteStatus | undefined>,
      ]);
      if (ts) setTailscale(ts);
      if (rt) setRoutes(rt);
    } catch {
      // Quiet when daemon is unavailable; parent Remote Control row reports errors.
    }
  }, [daemon]);

  useEffect(() => {
    if (!isRemoteOn) {
      setTailscale(undefined);
      setRoutes(undefined);
      return;
    }
    void load();
  }, [isRemoteOn, load]);

  if (!isRemoteOn) return null;

  const toggleTailscaleServe = async (enable: boolean) => {
    setTogglingServe(true);
    try {
      const {accountId} = await daemon.binding();
      const next = (await daemon.mutate('remoteControl.tailscaleServe', {
        accountId,
        action: enable ? 'enable' : 'disable',
      })) as TailscaleServeStatus;
      setTailscale(next);
      toaster.show({
        kind: 'success',
        title: enable ? t('Tailscale Serve enabled') : t('Tailscale Serve disabled'),
        ...(enable && next.serve.url ? {description: next.serve.url} : {}),
      });
      void load();
    } catch (error) {
      toaster.show({kind: 'error', title: messageOf(error) || t('Could not update Tailscale Serve.')});
    } finally {
      setTogglingServe(false);
    }
  };

  const probe = async () => {
    setProbing(true);
    try {
      const {accountId} = await daemon.binding();
      const next = (await daemon.mutate('remoteControl.probeRoutes', {accountId})) as RouteStatus;
      setRoutes(next);
    } catch (error) {
      toaster.show({kind: 'error', title: messageOf(error) || t('Could not test remote routes.')});
    } finally {
      setProbing(false);
    }
  };

  const updatePolicy = async (patch: {alwaysOn?: boolean; preferredRoute?: RoutePreference}) => {
    setSavingPolicy(true);
    try {
      const {accountId} = await daemon.binding();
      const next = (await daemon.mutate('remoteControl.setRoutePolicy', {accountId, ...patch})) as RouteStatus;
      setRoutes(next);
    } catch (error) {
      toaster.show({kind: 'error', title: messageOf(error) || t('Could not save route failover setting.')});
    } finally {
      setSavingPolicy(false);
    }
  };

  const ltr = (value: string) => `\u2066${value}\u2069`;
  const canEnableServe = !!tailscale?.running && !!tailscale.dnsName && tailscale.capMap.https;
  const tailscaleDescription = !tailscale
    ? ''
    : tailscale.serve.active && tailscale.serve.url
      ? t('Serving private tailnet HTTPS at {1}', ltr(tailscale.serve.url))
      : !tailscale.running
        ? (tailscale.error && !tailscale.backendState
            ? tailscale.error
            : t('Connect Tailscale on this Mac to enable private HTTPS Serve.'))
        : !tailscale.dnsName
          ? t('Enable MagicDNS in Tailscale to provision private HTTPS.')
          : !tailscale.capMap.https
            ? t('Enable HTTPS certificates in Tailscale to provision Serve.')
            : t('Provision private tailnet HTTPS for {1} with sealed device auth.', ltr(tailscale.dnsName));

  const routeSummary = routes
    ? ltr(routes.order.map(kind => {
      const probeInfo = routes.routes.find(item => item.route === kind);
      const label = ROUTE_LABELS[kind]();
      if (probeInfo?.reachable && probeInfo.latencyMs !== undefined) return `${label} (${probeInfo.latencyMs} ms)`;
      if (probeInfo?.available && probeInfo.lastCheckedAt && !probeInfo.reachable) return `${label} (${t('unreachable')})`;
      return label;
    }).join(' → '))
    : '';

  return (
    <>
      {tailscale?.installed ? (
        <Row title={t('Tailscale Serve')} description={tailscaleDescription}>
          <button
            type="button"
            className="kit-button kit-button--outline kit-button--sm"
            disabled={isTogglingServe || (!tailscale.serve.active && !canEnableServe)}
            onClick={() => void toggleTailscaleServe(!tailscale.serve.active)}
          >
            {isTogglingServe ? <Spinner /> : null}
            {tailscale.serve.active ? t('Disable') : t('Enable HTTPS')}
          </button>
        </Row>
      ) : null}
      {routes ? (
        <>
          <Row
            title={t('Route order')}
            description={routes.learnedRoute && routes.alwaysOn
              ? t('{1} · Preferred: {2}', routeSummary, ROUTE_LABELS[routes.learnedRoute]())
              : routeSummary}
          >
            <div className="remote-route-controls">
              <Select
                label={t('Route preference')}
                isSmall
                value={routes.preferredRoute}
                isDisabled={isSavingPolicy}
                options={[
                  {value: 'auto', label: t('Auto')},
                  {value: 'lan', label: t('LAN first')},
                  {value: 'tailscale', label: t('Tailscale first')},
                  {value: 'relay', label: t('Relay first')},
                ]}
                onChange={value => {
                  if (value === 'auto' || value === 'lan' || value === 'tailscale' || value === 'relay') {
                    void updatePolicy({preferredRoute: value});
                  }
                }}
              />
              <button
                type="button"
                className="kit-button kit-button--outline kit-button--sm"
                disabled={isProbing}
                onClick={() => void probe()}
              >
                {isProbing ? <Spinner /> : <RefreshCw size={14} strokeWidth={1.75} aria-hidden />}
                {t('Test')}
              </button>
            </div>
          </Row>
          <Row
            title={t('Always-on route failover')}
            description={t('Probe LAN, Tailscale, and Relay automatically and learn the fastest sealed route.')}
          >
            <Switch
              label={t('Always-on route failover')}
              isOn={routes.alwaysOn}
              isDisabled={isSavingPolicy}
              onChange={alwaysOn => void updatePolicy({alwaysOn})}
            />
          </Row>
        </>
      ) : null}
    </>
  );
}
