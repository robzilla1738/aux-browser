import {Maximize2, X} from 'lucide-react';
import {useContext, useEffect, useMemo, useRef, useState} from 'react';
import {VisualChatContext, VisualHostContext, type VisualHost} from './context.ts';
import {t} from '../../strings/t.ts';
import {chatPath, contextChanged, DOCUMENT_MESSAGE, FIRST_HEIGHT, isFinished, linkToOpen, pictureReferences, prepared, reportedHeight, SETTLE_MS, themeVariables, titleOf, withPictures, type Scheme} from './visual.ts';

export const FRAME_PAGE = '/aux-visual-frame.html';
const LIMITS = {previewMaxWidth: '1600', previewMaxHeight: '1600', previewMaxBytes: '1048576'};

/** The chat's own scheme: its color-scheme, else the system's. */
function schemeOf(element: Element): Scheme {
  const scheme = getComputedStyle(element).colorScheme;
  if (scheme === 'dark' || scheme === 'light') return scheme;
  return matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}

/** An Aux token as a colour the visual can use: resolved through a probe, so light-dark() and the tint are settled here. */
function themeOf(element: Element): {variables: Record<string, string>; scheme: Scheme} {
  const scheme = schemeOf(element);
  const probe = element.ownerDocument.createElement('span');
  probe.style.display = 'none';
  element.append(probe);
  const style = getComputedStyle(element);
  const read = (token: string) => {
    const value = style.getPropertyValue(token).trim();
    if (!value || token === '--aux-radius-base' || token === '--aux-font' || token === '--aux-font-mono') return value;
    probe.style.color = `var(${token})`;
    return getComputedStyle(probe).color;
  };
  const variables = themeVariables(read, scheme);
  probe.remove();
  return {variables, scheme};
}

const asData = (blob: Blob) =>
  new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });

/** Each picture of the chat the document names, read from the daemon; one that fails or is not an image is left as written. */
async function pictures(html: string, chatId: string | undefined, host: VisualHost): Promise<Map<string, string>> {
  const found = new Map<string, string>();
  if (!chatId || !host.readFile) return found;
  await Promise.all(
    pictureReferences(html).map(async reference => {
      const path = chatPath(reference, chatId);
      if (!path) return;
      try {
        const reply = await host.readFile!(chatId, path, LIMITS);
        if (reply.ok && reply.headers.get('content-type')?.startsWith('image/')) found.set(reference, await asData(await reply.blob()));
      } catch {
        // Left as written: the visual shows its own missing picture.
      }
    }),
  );
  return found;
}

/** The fence's code, and whether the fence is still open. */
export function VisualBlock({code, isIncomplete}: {code: string; isIncomplete: boolean}) {
  const [settled, setSettled] = useState<string>();
  useEffect(() => {
    if (isIncomplete) return;
    if (isFinished(code)) return setSettled(code);
    // A document that never closes is drawn once it has not changed for 1.5 s.
    const timer = setTimeout(() => setSettled(code), SETTLE_MS);
    return () => clearTimeout(timer);
  }, [code, isIncomplete]);
  if (settled === undefined || isIncomplete || settled !== code)
    return (
      <div className="chat-visual-placeholder" role="status">
        <span className="chat-visual-placeholder__words">{t('Building visual')}</span>
      </div>
    );
  return <VisualCard html={code} />;
}

export function VisualCard({html, fill = false}: {html: string; fill?: boolean}) {
  const host = useContext(VisualHostContext);
  const chatId = useContext(VisualChatContext);
  const place = useRef<HTMLDivElement>(null);
  const [document_, setDocument] = useState<string>();
  const [height, setHeight] = useState(FIRST_HEIGHT);
  const [isExpanded, setExpanded] = useState(false);
  const title = useMemo(() => titleOf(html, t('Visual')), [html]);
  useEffect(() => {
    let isCurrent = true;
    void pictures(html, chatId, host).then(found => {
      if (!isCurrent || !place.current) return;
      const {variables, scheme} = themeOf(place.current);
      setDocument(prepared(withPictures(html, found), variables, scheme));
    });
    return () => void (isCurrent = false);
  }, [html, chatId]);
  return (
    <div className="chat-visual" ref={place} style={{height: fill ? '100%' : height}}>
      {document_ !== undefined ? <VisualFrame html={document_} title={title} host={host} {...(!fill && {onHeight: setHeight})} /> : null}
      <button type="button" className="kit-button kit-button--ghost kit-button--icon-xs chat-visual__expand" aria-label={t('Expand visual')} title={t('Expand visual')} onClick={() => setExpanded(true)}>
        <Maximize2 size={14} strokeWidth={1.75} aria-hidden />
      </button>
      {isExpanded && document_ !== undefined ? <VisualDialog html={document_} title={title} host={host} onClose={() => setExpanded(false)} /> : null}
    </div>
  );
}

/** The frame page with the document posted to it; its reports and links, and the chat's theme changes, both ways. */
function VisualFrame({html, title, host, onHeight}: {html: string; title: string; host: VisualHost; onHeight?(height: number): void}) {
  const frame = useRef<HTMLIFrameElement>(null);
  // Whether the frame page has loaded: until it has, `onLoad` posts the document; after, a new document is posted at once.
  const loaded = useRef(false);
  const [scheme, setScheme] = useState<Scheme>('light');
  useEffect(() => {
    const element = frame.current!;
    const fromFrame = (event: MessageEvent) => {
      if (event.source !== element.contentWindow) return;
      const height = reportedHeight(event.data);
      if (height !== undefined) return onHeight?.(height);
      const url = linkToOpen(event.data);
      // Only a link the person just pressed, in this visual: a script cannot open one by itself.
      const hasActed = (navigator as {userActivation?: {isActive: boolean}}).userActivation?.isActive !== false;
      if (url && document.activeElement === element && hasActed) host.openLink?.(url);
    };
    window.addEventListener('message', fromFrame);
    // A change of the page's class or style (light, dark, the browser's tint) recolours an open visual.
    const tellTheme = () => {
      const {variables, scheme: now} = themeOf(element.parentElement!);
      setScheme(now);
      element.contentWindow?.postMessage(contextChanged(variables, now), '*');
    };
    const watcher = new MutationObserver(tellTheme);
    watcher.observe(document.documentElement, {attributes: true, attributeFilter: ['class', 'style', 'data-aux-scheme', 'data-aux-glass']});
    return () => (window.removeEventListener('message', fromFrame), watcher.disconnect());
  }, [host, onHeight]);
  // The document, then the theme as it is now: a document prepared earlier (or shown again in the dialog) takes
  // the page's current scheme at once rather than at its next change.
  const post = () => {
    const element = frame.current!;
    const {variables, scheme: now} = themeOf(element.parentElement!);
    element.contentWindow?.postMessage({type: DOCUMENT_MESSAGE, html}, '*');
    element.contentWindow?.postMessage(contextChanged(variables, now), '*');
    setScheme(now);
  };
  useEffect(() => void (loaded.current && post()), [html]);
  const onLoad = () => {
    loaded.current = true;
    post();
  };
  return <iframe ref={frame} className="chat-visual__frame" src={FRAME_PAGE} title={title} sandbox="allow-scripts allow-forms" style={{colorScheme: scheme}} onLoad={onLoad} />;
}

/** The same document in a dialog 85% of the window high. */
function VisualDialog({html, title, host, onClose}: {html: string; title: string; host: VisualHost; onClose(): void}) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => void dialog.current?.showModal(), []);
  return (
    <dialog ref={dialog} className="chat-visual-dialog" aria-label={title} onClose={onClose}>
      <p className="chat-visual-dialog__title">{title}</p>
      <button type="button" className="kit-button kit-button--ghost kit-button--icon-sm chat-visual-dialog__close" aria-label={t('Close')} onClick={() => dialog.current?.close()}>
        <X size={16} strokeWidth={1.75} aria-hidden />
      </button>
      <VisualFrame html={html} title={title} host={host} />
    </dialog>
  );
}
