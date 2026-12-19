import {PanelTop} from 'lucide-react';
import {useContext, useEffect, useRef, useState} from 'react';
import {t} from '../../strings/t.ts';
import type {McpAppStep} from '../rows.ts';
import type {Chat} from '../session/store.ts';
import {McpAppChat} from './mcp-context.ts';

export {McpAppChat};

/** MCP Apps' own sandboxed page: it may reach the origins the app declares, which the visual frame never does. */
const FRAME = '/aux-mcp-frame.html';
const PROTOCOL = '2026-01-26';
const MAX_MESSAGE = 400_000;

type ToolResult = {content: unknown[]; structuredContent?: unknown; isError?: boolean};
type Document = {server: string; title: string; html: string; input: Record<string, unknown>; result: ToolResult; tool: {name: string; inputSchema: unknown};
  /** The origins the app's resource declares (`_meta.ui.csp`), as the daemon checked them. */
  csp?: {resourceDomains: string[]; connectDomains: string[]}};
type Ticket = {ticket: string; server: string; name: string; arguments: Record<string, unknown>};
type Id = string | number;
type Pending = {kind: 'tool'; id: Id; ticket: Ticket} | {kind: 'message'; id: Id; text: string};

export function McpAppResult({step}: {step: McpAppStep}) {
  const chat = useContext(McpAppChat), receipt = step.result.details.mcpApp;
  const [opened, setOpened] = useState<Document>();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  if (!chat) return null;
  async function open() {
    setLoading(true);
    setError('');
    try {
      setOpened(await chat!.mcpApp.open(step.id) as Document);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : t('The interactive result could not open.'));
    } finally {
      setLoading(false);
    }
  }
  return <section className="chat-mcp-app" aria-label={receipt.title}>
    <header className="chat-mcp-app__header">
      <PanelTop size={16} aria-hidden />
      <div className="chat-mcp-app__title"><strong>{receipt.title}</strong><span>{receipt.server}</span></div>
      <button type="button" className="kit-button kit-button--ghost kit-button--sm kit-button--pill" disabled={loading} aria-expanded={!!opened}
        onClick={() => opened ? setOpened(undefined) : void open()}>{opened ? t('Close app') : loading ? t('Opening…') : t('Open app')}</button>
    </header>
    {error ? <p role="alert" className="chat-mcp-app__notice">{error}</p> : null}
    {opened ? <AppFrame chat={chat} document={opened} toolCallId={step.id} /> : null}
  </section>;
}

function recordOf(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function AppFrame({chat, document: app, toolCallId}: {chat: Chat; document: Document; toolCallId: string}) {
  const frame = useRef<HTMLIFrameElement>(null);
  const [height, setHeight] = useState(340);
  const [connection, setConnection] = useState<'connecting' | 'ready' | 'timed-out'>('connecting');
  const [actionError, setActionError] = useState('');
  const [pending, setPending] = useState<Pending>();
  const [busy, setBusy] = useState(false);
  const outstanding = useRef<Pending | 'preparing' | undefined>(undefined);
  const posted = useRef(false);
  const phase = useRef<'new' | 'initializing' | 'ready'>('new');
  const post = (message: object) => frame.current?.contentWindow?.postMessage({jsonrpc: '2.0', ...message}, '*');
  const report = (id: Id, message: string) => post({id, error: {code: -32000, message}});

  useEffect(() => {
    let current = true;
    const timeout = window.setTimeout(() => setConnection(value => value === 'connecting' ? 'timed-out' : value), 8_000);
    const fromFrame = (event: MessageEvent) => {
      if (event.source !== frame.current?.contentWindow || event.origin !== 'null') return;
      const message = recordOf(event.data), id = message?.id;
      if (message?.jsonrpc !== '2.0' || typeof message.method !== 'string') return;
      const {method} = message, params = recordOf(message.params);
      if (method === 'ui/notifications/initialized' && phase.current === 'initializing') {
        phase.current = 'ready';
        setConnection('ready');
        window.clearTimeout(timeout);
        post({method: 'ui/notifications/tool-input', params: {arguments: app.input}});
        post({method: 'ui/notifications/tool-result', params: app.result});
        return;
      }
      if (method === 'ui/notifications/size-changed' && phase.current === 'ready') {
        if (typeof params?.height === 'number' && Number.isFinite(params.height)) setHeight(Math.max(160, Math.min(720, Math.ceil(params.height))));
        return;
      }
      if ((typeof id !== 'string' || id.length > 128) && (typeof id !== 'number' || !Number.isFinite(id))) return;
      if (method === 'ping') return post({id, result: {}});
      if (method === 'ui/initialize' && phase.current === 'new') {
        phase.current = 'initializing';
        const css = getComputedStyle(frame.current!);
        const scheme = css.colorScheme;
        const dark = scheme === 'dark' || (scheme !== 'light' && matchMedia('(prefers-color-scheme: dark)').matches);
        return post({id, result: {protocolVersion: PROTOCOL, hostInfo: {name: 'Aux', version: '1.0.0'},
          hostCapabilities: {serverTools: {}, serverResources: {}, message: {text: {}}},
          hostContext: {theme: dark ? 'dark' : 'light', displayMode: 'inline', availableDisplayModes: ['inline'],
            styles: {variables: {
              '--color-background-primary': css.getPropertyValue('--aux-page'),
              '--color-text-primary': css.getPropertyValue('--aux-text'),
              '--color-text-secondary': css.getPropertyValue('--aux-muted-text'),
              '--color-border-primary': css.getPropertyValue('--aux-border'),
              '--border-radius-md': css.getPropertyValue('--aux-radius-md'),
              '--font-sans': css.getPropertyValue('--aux-font'),
            }},
            containerDimensions: {width: frame.current?.clientWidth, maxHeight: 720},
            platform: 'desktop', toolInfo: {id: toolCallId, tool: app.tool}}}});
      }
      if (phase.current !== 'ready') return report(id, 'Initialize the MCP app first.');
      if (method === 'resources/read') {
        if (typeof params?.uri !== 'string' || params.uri.length > 2048) return report(id, 'Choose an MCP resource URI.');
        void chat.mcpApp.read(toolCallId, params.uri).then(result => {
          if (current) post({id, result});
        }).catch(failure => {
          if (current) report(id, failure instanceof Error ? failure.message : 'The MCP resource is unavailable.');
        });
        return;
      }
      if (method !== 'tools/call' && method !== 'ui/message') return report(id, 'This MCP app method is unavailable.');
      if (outstanding.current) return report(id, 'Wait for the current approval.');
      if (method === 'ui/message') {
        if (params?.role !== 'user') return report(id, 'This app can add plain text to the chat draft.');
        const chunks: string[] = [];
        for (const value of Array.isArray(params.content) ? params.content : [params.content]) {
          const part = recordOf(value);
          if (part?.type !== 'text' || typeof part.text !== 'string') return report(id, 'This app can add plain text to the chat draft.');
          chunks.push(part.text);
        }
        const text = chunks.join('\n').trim();
        if (!text || text.length > MAX_MESSAGE) return report(id, 'The message is empty or too long.');
        const asked = {kind: 'message' as const, id, text};
        outstanding.current = asked;
        setPending(asked);
        return;
      }
      const args = params?.arguments === undefined ? {} : recordOf(params.arguments);
      if (typeof params?.name !== 'string' || !args) return report(id, 'Choose an MCP tool and its arguments.');
      try {
        if (new TextEncoder().encode(JSON.stringify(args)).length > 32 * 1024) return report(id, 'The tool arguments are too large.');
      } catch {
        return report(id, 'Choose JSON tool arguments.');
      }
      outstanding.current = 'preparing';
      void chat.mcpApp.prepare(toolCallId, params.name, args).then(result => {
        if (!current) return;
        const asked = {kind: 'tool' as const, id, ticket: result as Ticket};
        outstanding.current = asked;
        setPending(asked);
      }).catch(failure => {
        if (!current) return;
        outstanding.current = undefined;
        report(id, failure instanceof Error ? failure.message : 'The MCP action is unavailable.');
      });
    };
    window.addEventListener('message', fromFrame);
    return () => {
      current = false;
      window.clearTimeout(timeout);
      window.removeEventListener('message', fromFrame);
    };
  }, [app, chat, toolCallId]);

  async function decide(asked: Pending, allow: boolean) {
    if (busy || outstanding.current !== asked) return;
    setBusy(true);
    setActionError('');
    try {
      const result = asked.kind === 'tool' ? await chat.mcpApp.decide(asked.ticket.ticket, allow) : allow ? chat.mcpApp.addDraft(asked.text) : {};
      if (allow) post({id: asked.id, result});
      else report(asked.id, 'The user did not allow this action.');
    } catch (failure) {
      const message = failure instanceof Error ? failure.message : t('The app’s request failed.');
      setActionError(message);
      report(asked.id, message);
    } finally {
      outstanding.current = undefined;
      setPending(undefined);
      setBusy(false);
    }
  }
  return <>
    {connection === 'connecting' ? <p className="chat-mcp-app__notice" role="status">{t('Loading interactive result…')}</p> : null}
    {connection === 'timed-out' ? <p className="chat-mcp-app__notice" role="alert">{t('The interactive result did not finish loading. Close it and try again.')}</p> : null}
    {actionError ? <p className="chat-mcp-app__notice" role="alert">{actionError}</p> : null}
    <iframe ref={frame} className="chat-mcp-app__frame" src={FRAME} style={{height}} sandbox="allow-scripts" title={app.title}
      onLoad={() => {
        // The trusted frame writes the supplied document once. A later navigation cannot re-initialize it.
        if (posted.current) return;
        posted.current = true;
        frame.current?.contentWindow?.postMessage({type: 'aux-mcp-document-v1', html: app.html, csp: app.csp}, '*');
      }} />
    {pending ? <div className="chat-mcp-app__approval" role="group" aria-label={t('MCP app approval')}>
      <strong>{pending.kind === 'tool' ? t('Allow {1} to run {2}?', pending.ticket.server, pending.ticket.name) : t('Add this text to your draft?')}</strong>
      <pre>{pending.kind === 'tool' ? JSON.stringify(pending.ticket.arguments, null, 2) : pending.text}</pre>
      <div className="chat-mcp-app__actions">
        <button type="button" className="kit-button kit-button--ghost kit-button--sm kit-button--pill" disabled={busy} onClick={() => void decide(pending, false)}>{t('Deny')}</button>
        <button type="button" className="kit-button kit-button--default kit-button--sm kit-button--pill" disabled={busy} aria-busy={busy}
          onClick={() => void decide(pending, true)}>{pending.kind === 'tool' ? t('Allow once') : t('Add to draft')}</button>
      </div>
    </div> : null}
  </>;
}
