import {useEffect, useRef, useState, useSyncExternalStore} from 'react';
import type {WidgetSpec, WidgetState} from '../../../shared/widgets.ts';
import {t} from '../strings/t.ts';
import {FramePlaceholder} from './Placeholder.tsx';
import {installWidgetStorage} from './install-storage.js';
import {widgetSession, type WidgetStorage} from './storage.ts';

type Props = {
  html: string;
  data: unknown;
  spec: WidgetSpec;
  storage?: WidgetStorage & {id: string};
  version?: number;
};

// Only the bootstrap is code. State and data (including literal </script>)
// are JSON inputs and never become markup.
function literal(value: unknown) {
  return 'JSON.parse(' + JSON.stringify(JSON.stringify(value ?? null)).replaceAll('<', '\\u003c') + ')';
}

function documentSource(frame: HTMLIFrameElement, {html, data, spec}: Props, values: WidgetState['values']) {
  const css = getComputedStyle(frame.parentElement!);
  // Chromium paints the frame opaque when its scheme disagrees with the host.
  const theme = getComputedStyle(frame).colorScheme;
  const font = spec.font === 'serif' ? 'Georgia,serif' : spec.font === 'mono' ? 'monospace' : '-apple-system,sans-serif';
  const prefix = `<style>:root{color-scheme:${theme};--widget-accent:${spec.accent ?? css.color}}
    body{margin:0;color:${css.color};font:${css.fontWeight} ${css.fontSize} ${font};text-align:${css.textAlign}}</style>`;
  return prefix + `<script>
    window.widgetData=${literal(data)};
    (port => {
      delete window.auxWidgetPort;
      (${installWidgetStorage.toString()})(${literal(values)},
        msg => port?.postMessage(msg), receive => { if (port) port.onmessage = event => receive(event.data) });
    })(window.auxWidgetPort);
  </script>` + html;
}

/** Reuse Aux's opaque, offline visual page. A private channel for this one
 * frame can edit just its own values. It never dispatches tools or actions. */
export function Custom(props: Props) {
  const {html, spec, data, storage, version} = props;
  const [session] = useState(() => widgetSession(storage));
  const {values, issue} = useSyncExternalStore(session.subscribe, session.read, session.read);
  const link = useRef<MessagePort | undefined>(undefined);
  const lastEdit = useRef<unknown>(undefined);
  useEffect(() => { void session.refresh(version); }, [session, version]);
  useEffect(() => () => link.current?.close(), []);
  useEffect(() => {
    // A late echo of a local keystroke would undo more recent typing.
    if (values && values !== lastEdit.current) link.current?.postMessage({type: 'aux-widget-storage-update-v1', values});
  }, [values]);

  return <>
    {issue && <div className="widget-actions" role="alert">
      {issue === 'conflict' ? <>
        <small>{t('This widget changed elsewhere')}</small>
        <button type="button" className="kit-button kit-button--xs kit-button--outline"
          onClick={() => void session.resolve(true)}>{t('Keep mine')}</button>
        <button type="button" className="kit-button kit-button--xs kit-button--ghost"
          onClick={() => void session.resolve(false)}>{t('Use saved version')}</button>
      </> : <>
        <small>{values ? t('Unsaved changes') : t('Could not load widgets.')}</small>
        <button type="button" className="kit-button kit-button--xs kit-button--outline"
          onClick={() => void session.refresh()}>{t('Retry')}</button>
      </>}
    </div>}
    {values ? <iframe
      className="widget-frame"
      key={JSON.stringify([html, data, spec.appearance, spec.font, spec.accent])}
      title={spec.title}
      sandbox="allow-scripts"
      src="/aux-visual-frame.html"
      onLoad={(event) => {
        const frame = event.currentTarget;
        // Never resend the input on a subsequent navigation or document rewrite.
        if (frame.dataset.initialized) return;
        frame.dataset.initialized = 'true';
        const message = {type: 'aux-visual-document-v2', html: documentSource(frame, props, values)};
        if (!storage) return frame.contentWindow?.postMessage(message, '*');
        link.current?.close();
        const {port1, port2} = new MessageChannel();
        link.current = port1;
        port1.onmessage = event => {
          lastEdit.current = event.data?.values;
          void session.receive(event.data);
        };
        frame.contentWindow?.postMessage(message, '*', [port2]);
      }}
    /> : !issue && <FramePlaceholder />}
  </>;
}
