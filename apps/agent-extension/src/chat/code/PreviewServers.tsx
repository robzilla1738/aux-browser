import {ArrowRightLeft, Camera, ChevronDown, ChevronRight, CircleAlert, Columns2, Globe, MousePointer2, RotateCw, X} from 'lucide-react';
import {useEffect, useRef, useState} from 'react';
import {Switch} from '../../settings/kit/Kit.tsx';
import {base64ToBytes} from '../../platform/base64.ts';
import {bindDevPreview, MAX_PREVIEW_EDGE, MIN_PREVIEW_EDGE, isPreviewSize, localPreviewAddress, routeAtPort, type DevPreview, type PreviewCapture, type PreviewSize} from '../../platform/dev-preview.ts';
import {t} from '../../strings/t.ts';
import {codeError, previewErrorPlace, previewErrorsReport, type DevServer, type PreviewConsoleError, type PreviewErrorsReply, type PreviewFailedRequest, type Server as LocalServer} from './code.ts';
import {invalidateCode, setCode, useCode} from './data.ts';
import {setStored, useStored} from './hooks.ts';
import {attachToChat, CodeEmpty, CodeIconButton, focusMainComposer, useCodeHost} from './parts.tsx';

interface RemoteServerEntry {
  port: number;
  host: string;
  command?: string;
  forwarded: boolean;
  forwardId?: string;
  localPort?: number;
  previewUrl?: string;
}

interface RemoteServersResponse {
  hostId: string;
  hostName: string;
  servers: RemoteServerEntry[];
}

const PRESETS = [{id: 'phone', size: {width: 390, height: 844}}, {id: 'tablet', size: {width: 768, height: 1024}}] as const;
const presetOf = (size: PreviewSize | null) => size ? PRESETS.find(preset => preset.size.width === size.width && preset.size.height === size.height)?.id ?? 'custom' : 'pane';

function previewFiles({image, size, url, component}: PreviewCapture) {
  const dimensions = size.width + '×' + size.height;
  const address = new URL(url);
  // Credentials and transient query values do not belong in an attachment.
  const originAndPath = address.origin + address.pathname;
  const metadata = [
    `Preview: ${originAndPath}`,
    `Viewport: ${dimensions} CSS px`,
    `Orientation: ${size.width > size.height ? 'landscape' : 'portrait'}`,
    ...(component ? [`Selected page element: ${JSON.stringify(component)}`] : []),
  ].join('\n') + '\n';
  const basename = component ? 'preview-component' : 'preview';
  return [
    ...(image ? [new File([base64ToBytes(image)], `${basename}-${dimensions}.png`, {type: 'image/png'})] : []),
    new File([metadata], `${basename}-viewport.txt`, {type: 'text/plain'}),
  ];
}

type Source = {kind: 'preview' | 'servers'; tabId: number; origin?: string};

function serverList(local: readonly LocalServer[], started: readonly DevServer[], origin?: string) {
  const byPort = new Map(local.map(server => [server.port, server]));
  for (const server of started) {
    for (const port of server.ports) {
      if (!byPort.has(port)) byPort.set(port, {port, command: server.command, url: 'http://localhost:' + port});
    }
  }
  const address = localPreviewAddress(origin);
  if (address) {
    const port = Number(address.port || (address.protocol === 'https:' ? 443 : 80));
    byPort.set(port, {...byPort.get(port), port, url: address.href});
  }
  return [...byPort.values()];
}

export function PreviewServers({servers: local, devServers = [], source, isRemote = false}: {servers: readonly LocalServer[]; devServers?: readonly DevServer[]; source?: Source; isRemote?: boolean}) {
  const servers = source ? serverList(local, devServers, source.origin) : local;
  const {api, sessionId, openBeside, openDevPreview, chat, toast} = useCodeHost();
  const pending = useRef(0);
  const [working, setWorking] = useState<string>();
  const [active, setActive] = useState<{request: number; preview: DevPreview}>();
  const {data, error} = useCode<RemoteServersResponse>(api, sessionId, 'sshRemoteServers', {}, {enabled: isRemote});
  const remote = error ? null : data ?? null;
  const [forwardingPort, setForwardingPort] = useState<number>();
  useEffect(() => () => { pending.current++; }, []);
  useEffect(() => {
    if (!active) return;
    const stop = active.preview.onClosed(() => setActive(current => current === active ? undefined : current));
    return () => { stop(); active.preview.close(); };
  }, [active]);

  useEffect(() => {
    if (source?.kind !== 'preview' || !source.origin) return;
    const browser = (globalThis as {chrome?: Parameters<typeof bindDevPreview>[0]}).chrome;
    if (!browser) return;
    const request = ++pending.current;
    void bindDevPreview(browser, source.tabId, source.origin).then(preview => {
      if (!preview) return;
      if (request === pending.current) setActive({request, preview});
      else preview.close();
    });
  }, [source]);

  async function open(url: string) {
    if (!openDevPreview || !localPreviewAddress(url)) return openBeside(url);
    const request = ++pending.current;
    setWorking(url);
    try {
      const preview = await openDevPreview(url);
      if (preview && request === pending.current) setActive({request, preview});
      else preview?.close();
    } catch {
      if (request === pending.current) openBeside(url);
    } finally {
      if (request === pending.current) setWorking(undefined);
    }
  }

  async function switchPort(port: number) {
    if (!source?.origin) return;
    const tabs = (globalThis as {chrome?: {tabs: {
      get(id: number): Promise<{url?: string; pendingUrl?: string}>;
      update(id: number, details: {url: string; active: boolean}): Promise<unknown>;
    }}}).chrome?.tabs;
    if (!tabs) return;
    try {
      const tab = await tabs.get(source.tabId);
      const url = !tab.pendingUrl && routeAtPort(tab.url, source.origin, port);
      if (!url) throw Error(t('This item is no longer available.'));
      await tabs.update(source.tabId, {url, active: true});
    } catch (error) {
      toast('error', error instanceof Error ? error.message : String(error));
    }
  }

  async function openRemote(server: RemoteServerEntry) {
    if (server.previewUrl) return open(server.previewUrl);
    if (!remote) return;
    setForwardingPort(server.port);
    try {
      const reply = (await api.mutate<{forward: {id: string; localPort: number; previewUrl: string}}>('sshForwardStart', {
        hostId: remote.hostId,
        mode: 'local',
        remotePort: server.port,
        ...(server.command ? {command: server.command} : {}),
      })) as {forward: {id: string; localPort: number; previewUrl: string}};
      invalidateCode(sessionId, ['sshRemoteServers']);
      await open(reply.forward.previewUrl);
    } catch (error) {
      toast('error', error instanceof Error ? error.message : t('Could not forward remote dev server.'));
    } finally {
      setForwardingPort(undefined);
    }
  }

  async function stopRemoteForward(forwardId: string) {
    try {
      await api.mutate('sshForwardStop', {forwardId});
      invalidateCode(sessionId, ['sshRemoteServers']);
    } catch (error) {
      toast('error', error instanceof Error ? error.message : t('Could not stop port forward.'));
    }
  }

  const remoteServers = remote?.servers ?? [];
  const isWatching = Boolean(active) || servers.length > 0 || remoteServers.length > 0;
  const errors = <PreviewErrors address={source?.origin} isWatching={isWatching} />;
  if (!servers.length && !remoteServers.length && !active) return <>{errors}<CodeEmpty>{t('Servers this project runs show here. Start one from Scripts, or ask the agent.')}</CodeEmpty></>;
  return (
    <>
      {errors}
      {servers.map(server => {
        const destination = source?.origin && routeAtPort(source.origin, source.origin, server.port);
        const transfer = destination && new URL(destination).origin !== source?.origin;
        return (
          <div key={server.url} className="code-remote-server">
            <button type="button" className="code-row" title={t('Open {1} beside the chat', server.url)} disabled={!!working} onClick={() => void open(server.url)}>
              <span className="code-dot" data-running />
              <span className="code-server__port">{URL.parse(server.url)?.host ?? 'localhost:' + server.port}</span>
              <span className="code-muted code-server__command">{server.command}</span>
              <Columns2 className="code-muted" size={14} strokeWidth={2} aria-hidden />
            </button>
            {transfer && <CodeIconButton label={t('Open {1}', new URL(destination).host)} onClick={() => void switchPort(server.port)}>
              <ArrowRightLeft size={14} aria-hidden />
            </CodeIconButton>}
          </div>
        );
      })}
      {remoteServers.map(server => (
        <div key={`ssh:${remote!.hostId}:${server.port}`} className="code-remote-server">
          <button
            type="button"
            className="code-row"
            title={server.previewUrl
              ? t('Open forwarded {1} ({2}) beside the chat', server.previewUrl, remote!.hostName)
              : t('Forward port {1} from {2} and open in Aux', server.port, remote!.hostName)}
            disabled={!!working || forwardingPort === server.port}
            onClick={() => void openRemote(server)}
          >
            <Globe className="code-muted" size={13} strokeWidth={1.75} aria-hidden />
            <span className="code-server__port" dir="ltr">
              {server.localPort ? `localhost:${server.localPort} → :${server.port}` : `${remote!.hostName}:${server.port}`}
            </span>
            <span className="code-muted code-server__command">{server.command ?? remote!.hostName}</span>
            <Columns2 className="code-muted" size={14} strokeWidth={2} aria-hidden />
          </button>
          {server.forwardId ? (
            <CodeIconButton label={t('Stop forwarding port {1}', server.port)} onClick={() => void stopRemoteForward(server.forwardId!)}>
              <X size={13} aria-hidden />
            </CodeIconButton>
          ) : null}
        </div>
      ))}
      {active ? (
        <ViewportControls
          key={active.request}
          preview={active.preview}
          close={() => setActive(undefined)}
          attach={async capture => attachToChat(chat, previewFiles(capture))}
          report={message => toast('error', message)}
        />
      ) : null}
    </>
  );
}

const PREVIEW_ERRORS_POLL_MS = 6_000;
const autoAttachKey = (sessionId: string) => `aux.code.preview-errors.auto.${sessionId}`;
const NO_ERRORS = {consoleErrors: [] as PreviewConsoleError[], failedRequests: [] as PreviewFailedRequest[], totalCount: 0, latestSeq: 0};
const errorIds = (errors: Pick<PreviewErrorsReply, 'consoleErrors' | 'failedRequests'>) => [...errors.consoleErrors.map(error => 'console:' + error.id), ...errors.failedRequests.map(request => 'request:' + request.requestId)];

/** The preview's live errors (`code.previewErrors`): console errors, uncaught exceptions and failed requests, read again
 * when the daemon says there are new ones and while a preview or server is up. A count opens the list; Attach to chat
 * puts them in the draft, and with Auto-attach on, each new batch goes there once. A daemon without them shows nothing. */
function PreviewErrors({address, isWatching}: {address: string | undefined; isWatching: boolean}) {
  const {api, sessionId, chat, toast} = useCodeHost();
  const input = address ? {url: address} : {};
  const {data, error} = useCode<PreviewErrorsReply>(api, sessionId, 'previewErrors', input, {
    staleTime: 1_000, poll: read => (read.status === 'ok' && read.data?.available && isWatching ? PREVIEW_ERRORS_POLL_MS : false),
  });
  const isAvailable = !error && data?.available === true && Array.isArray(data.consoleErrors) && Array.isArray(data.failedRequests);
  const [hiddenThrough, setHiddenThrough] = useState(-1);
  const shown = isAvailable && data.latestSeq > hiddenThrough ? data : NO_ERRORS;
  const count = Math.max(shown.totalCount, shown.consoleErrors.length + shown.failedRequests.length);
  const [isOpen, setOpen] = useState(false);
  const [isBusy, setBusy] = useState(false);
  const isAuto = useStored(autoAttachKey(sessionId), null) === '1';

  async function attach(errors: Pick<PreviewErrorsReply, 'consoleErrors' | 'failedRequests'>, done: string) {
    const report = previewErrorsReport(errors, data?.url ?? address);
    try {
      if (report.isLong) await attachToChat(chat, [new File([report.full], 'preview-errors.md', {type: 'text/markdown'})]);
      chat.addDraft(report.isLong ? report.summary + '\n\n' + t('The full list is attached.') : report.full);
      focusMainComposer();
      toast('success', done);
    } catch (failure) {
      toast('error', t('Could not add the preview errors to chat. {1}', codeError(failure)));
    }
  }

  // Auto-attach: errors already there when it is switched on (or the page opens) stay; each later batch goes once.
  const autoFrom = useRef<{seq: number; seen: Set<string>}>(undefined);
  useEffect(() => {
    if (!isAuto) return void (autoFrom.current = undefined);
    if (!isAvailable) return;
    const from = autoFrom.current;
    if (!from) return void (autoFrom.current = {seq: data.latestSeq, seen: new Set(errorIds(data))});
    if (data.latestSeq <= from.seq) return;
    from.seq = data.latestSeq;
    const fresh = {consoleErrors: data.consoleErrors.filter(each => !from.seen.has('console:' + each.id)), failedRequests: data.failedRequests.filter(each => !from.seen.has('request:' + each.requestId))};
    errorIds(fresh).forEach(id => from.seen.add(id));
    if (fresh.consoleErrors.length || fresh.failedRequests.length) void attach(fresh, t('New preview errors added to chat draft.'));
  }, [isAuto, isAvailable, data?.latestSeq]);

  async function clear() {
    if (!data) return;
    setBusy(true);
    try {
      await api.mutate('clearPreviewErrors', data.targetId ? {targetId: data.targetId} : {});
      setCode(api, sessionId, 'previewErrors', input, {...data, consoleErrors: [], failedRequests: [], totalCount: 0});
    } catch {
      // A daemon without it: the list is cleared here until new errors arrive.
      setHiddenThrough(data.latestSeq);
    } finally {
      setOpen(false);
      setBusy(false);
      invalidateCode(sessionId, ['previewErrors']);
    }
  }

  if (!isAvailable || (!count && !isAuto)) return null;
  return (
    <div className="code-preview-errors" role="group" aria-label={t('Preview errors')}>
      <div className="code-preview-errors__bar">
        {count ? (
          <button type="button" className="code-preview-errors__count" aria-expanded={isOpen} onClick={() => setOpen(open => !open)}>
            <CircleAlert size={13} strokeWidth={1.75} aria-hidden />
            <span className="code-tabular">{count === 1 ? t('{1} preview error', count) : t('{1} preview errors', count)}</span>
            {isOpen ? <ChevronDown size={13} strokeWidth={1.75} aria-hidden /> : <ChevronRight size={13} strokeWidth={1.75} aria-hidden />}
          </button>
        ) : (
          <span className="code-muted">{t('No preview errors')}</span>
        )}
        <span className="code-card__space" />
        {count ? (
          <>
            <button type="button" className="kit-button kit-button--ghost kit-button--xs" disabled={isBusy} onClick={() => void attach(shown, t('Preview errors added to chat draft.'))}>{t('Attach to chat')}</button>
            <button type="button" className="kit-button kit-button--ghost kit-button--xs" disabled={isBusy} onClick={() => void clear()}>{t('Clear')}</button>
          </>
        ) : null}
        <label className="code-preview-errors__auto">
          {t('Auto-attach errors')}
          <Switch label={t('Auto-attach errors')} isOn={isAuto} onChange={isOn => setStored(autoAttachKey(sessionId), isOn ? '1' : null)} />
        </label>
      </div>
      {isOpen && count ? (
        <ul className="code-preview-errors__list">
          {shown.consoleErrors.map(each => (
            <li key={'console:' + each.id} className="code-preview-errors__item">
              <span className="code-preview-errors__kind">{each.type}</span>
              <span className="code-preview-errors__text">{each.text}</span>
              {each.url ? <span className="code-muted code-preview-errors__place" dir="ltr">{previewErrorPlace(each)}</span> : null}
              {each.stack ? (
                <details className="code-preview-errors__stack">
                  <summary>{t('Stack')}</summary>
                  <pre dir="ltr">{each.stack}</pre>
                </details>
              ) : null}
            </li>
          ))}
          {shown.failedRequests.map(each => (
            <li key={'request:' + each.requestId} className="code-preview-errors__item">
              <span className="code-preview-errors__kind">{each.method}</span>
              <span className="code-preview-errors__text code-tabular">{each.status || each.failed || t('Failed')}</span>
              <span className="code-muted code-preview-errors__place" dir="ltr">{each.url}</span>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

function ViewportControls({preview, close, attach, report}: {preview: DevPreview; close(): void; attach(capture: PreviewCapture): Promise<void>; report(message: string): void}) {
  const [selected, setSelected] = useState<PreviewSize | null>(null);
  const [preset, setPreset] = useState('pane');
  const [width, setWidth] = useState('390');
  const [height, setHeight] = useState('844');
  const [busy, setBusy] = useState(false);
  const [picking, setPicking] = useState(false);
  const edited = {width: Number(width), height: Number(height)};
  const valid = isPreviewSize(edited);

  async function run(action: () => Promise<void>) {
    setBusy(true);
    try {
      await action();
    } catch (error) {
      const message = error instanceof Error ? error.message : '';
      if (message === 'cancelled' || message === 'closed') return;
      report(message === 'in-use' ? t('Close DevTools or finish the agent’s work in this preview, then try again.') : message === 'changed' ? t('The preview page changed. Try attaching it again.') : t('Could not update the preview. Reopen the preview and try again.'));
    } finally {
      setBusy(false);
    }
  }

  function resize(size: PreviewSize | null) {
    void run(async () => {
      await preview.resize(size);
      setSelected(size);
      setPreset(presetOf(size));
      if (size) {
        setWidth(String(size.width));
        setHeight(String(size.height));
      }
    });
  }
  function choose(id: string) {
    if (id === 'custom') return setPreset(id);
    resize(PRESETS.find(each => each.id === id)?.size ?? null);
  }

  function pickComponent() {
    if (picking) return void preview.cancelPick().catch(() => {});
    void run(async () => {
      setPicking(true);
      try { await attach(await preview.pick()); }
      finally { setPicking(false); }
    });
  }

  return (
    <div className="code-preview-controls" role="group" aria-label={t('Preview viewport')}>
      <div className="code-preview-controls__row">
        <label className="code-preview-controls__preset">
          {t('Preview viewport')}
          <select className="kit-select" value={preset} disabled={busy} onChange={event => choose(event.target.value)}>
            <option value="pane">{t('Fit pane')}</option>
            <option value="phone">{t('Phone')}</option>
            <option value="tablet">{t('Tablet')}</option>
            <option value="custom">{t('Custom')}</option>
          </select>
        </label>
        <CodeIconButton label={t('Rotate preview')} isDisabled={busy || !selected} onClick={() => selected && resize({width: selected.height, height: selected.width})}>
          <RotateCw size={14} aria-hidden />
        </CodeIconButton>
        <CodeIconButton label={t('Attach preview to message')} isDisabled={busy} onClick={() => void run(async () => attach(await preview.capture()))}>
          <Camera size={14} aria-hidden />
        </CodeIconButton>
        <CodeIconButton label={picking ? t('Cancel component selection') : t('Pick a component to attach')} isDisabled={busy && !picking} isPressed={picking} onClick={pickComponent}>
          <MousePointer2 size={14} aria-hidden />
        </CodeIconButton>
        <CodeIconButton label={t('Close preview controls')} onClick={close}><X size={14} aria-hidden /></CodeIconButton>
      </div>
      {preset !== 'pane' ? <form className="code-preview-controls__row" onSubmit={event => (event.preventDefault(), valid && resize(edited))}>
        <input className="kit-input" type="number" min={MIN_PREVIEW_EDGE} max={MAX_PREVIEW_EDGE} step={1} aria-label={t('Viewport width in CSS pixels')} value={width} onChange={event => (setWidth(event.target.value), setPreset('custom'))} disabled={busy} />
        <span aria-hidden>×</span>
        <input className="kit-input" type="number" min={MIN_PREVIEW_EDGE} max={MAX_PREVIEW_EDGE} step={1} aria-label={t('Viewport height in CSS pixels')} value={height} onChange={event => (setHeight(event.target.value), setPreset('custom'))} disabled={busy} />
        <button type="submit" className="code-text-button" disabled={busy || !valid}>{t('Apply size')}</button>
      </form> : null}
      <span className="code-muted" role="status">{picking ? t('Select a component in the preview.') : selected ? t('{1} × {2} CSS px', selected.width, selected.height) : t('Preview fits its pane.')}</span>
    </div>
  );
}
