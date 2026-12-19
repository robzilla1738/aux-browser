import {commandTimestamps, notePhoneMessage} from './phone-messages.ts';
import {isAllowedProcedure, isAllowedWsPath, type Envelope, type RpcEnvelope, type WsEnvelope} from './protocol.ts';
import {PREVIEW_STREAM_PATH} from './development-preview.ts';

export interface LocalSocket {
  send(text: string): void;
  close(code?: number, reason?: string): void;
  onMessage(listener: (text: string) => unknown): void;
  onClose(listener: (code: number, reason: string) => void): void;
}

export type RemoteHandlerDeps = {
  accountId: number;
  /** The name this Mac approved the device under, when it has one. */
  deviceName?: string | undefined;
  call(path: string, input: unknown): Promise<unknown>;
  openLocal(path: string): LocalSocket;
  openPreview?(chatId: string, previewId: string): LocalSocket;
  deliver(envelope: Envelope): unknown;
  log?(message: string, fields?: Record<string, unknown>): void;
};

const STARTS_CHAT = new Set(['sessions.create', 'sessions.createAndPrompt']);
/** A chat's socket, where a phone's follow-ups, steers and queued messages arrive. */
const CHAT_SOCKET = /^\/agents\/chat\/([^/?#]+)/;
const CONTROLLER_LENGTH = 24;

/** The short name a paired `aux` CLI's chats and REPLs carry as their trigger's `controller`, which the sidebar groups
 * their tabs under ("Grok Bot" opens "Grok Tabs"): the device's name without control characters or a trailing "Bot", at
 * most CONTROLLER_LENGTH characters. None when nothing is left. */
export function controllerName(deviceName: string): string | undefined {
  const name = deviceName.replace(/[\p{Cc}\p{Cf}]/gu, '').replace(/\s+/gu, ' ').trim();
  const short = name.replace(/[\s._-]+bot$/iu, '').replace(/(?<=\p{Ll})Bot$/u, '').trim() || name;
  const characters = [...short];
  return characters.length > CONTROLLER_LENGTH ? `${characters.slice(0, CONTROLLER_LENGTH - 1).join('').trimEnd()}…` : short || undefined;
}

/** The one Remote Control authorization and dispatch path. Only an admitted phone's sealed session reaches it
 * (direct-peer.ts), on the private network or through the relay; nothing unsealed does. */
export function createRemoteHandler(deps: RemoteHandlerDeps) {
  const channels = new Map<string, LocalSocket>();
  /** Each open chat socket's chat. */
  const chatOf = new Map<string, string>();
  const previews = new Set<string>();
  const deliver = deps.deliver;
  const fire = (envelope: Envelope) => {
    const sent = deliver(envelope);
    if (sent && typeof (sent as Promise<unknown>).then === 'function') (sent as Promise<unknown>).catch(() => {});
  };
  const log = deps.log ?? (() => {});
  const controller = deps.deviceName === undefined ? undefined : controllerName(deps.deviceName);

  async function answer({id, path, payload}: RpcEnvelope) {
    if (!path || !isAllowedProcedure(path)) return fire({ch: 'rpc', id, dir: 'res', error: {code: 'FORBIDDEN', message: `Procedure is not allowlisted: ${path}`}});
    let input = payload;
    if (payload && typeof payload === 'object' && !Array.isArray(payload)) {
      const fields = payload as {trigger?: {source?: unknown}; id?: unknown; message?: {timestamp?: unknown}};
      if (path === 'sessions.createAndPrompt') notePhoneMessage(deps.accountId, fields.id, fields.message?.timestamp);
      // A chat's trigger and a REPL's controller are the Mac's to say, never the device's.
      const {controller: _claimed, ...unclaimed} = fields as typeof fields & {controller?: unknown};
      const cli = fields.trigger?.source === 'cli' ? {client: 'cli', ...controller ? {controller} : {}} : {};
      input = path === 'cli.replStart' || path === 'cli.browserRoute' ? {...unclaimed, accountId: deps.accountId, ...controller ? {controller} : {}}
        : {...fields, accountId: deps.accountId, ...STARTS_CHAT.has(path) ? {trigger: {type: 'user', source: 'remote', ...cli}} : {}};
    }
    try {
      fire({ch: 'rpc', id, dir: 'res', payload: (await deps.call(path, input)) ?? null});
    } catch (error) {
      log('[RemoteControl] RPC failed', {path, error: error instanceof Error ? error.message : String(error)});
      const {code, message} = error as {code?: unknown; message?: unknown};
      fire({ch: 'rpc', id, dir: 'res', error: {code: typeof code === 'string' ? code : 'INTERNAL_SERVER_ERROR', message: typeof message === 'string' && message ? message : 'Remote Control RPC failed'}});
    }
  }

  function channel({id, dir, path, payload}: WsEnvelope) {
    if (dir === 'open') {
      const preview = path?.match(PREVIEW_STREAM_PATH);
      if (!path || !isAllowedWsPath(path) || (preview && !deps.openPreview))
        return fire({ch: 'ws', id, dir: 'close', code: 1008, reason: 'path not allowlisted'});
      let previewChat: string | undefined;
      if (preview) {
        try { previewChat = decodeURIComponent(preview[1]!); }
        catch { return fire({ch: 'ws', id, dir: 'close', code: 1008, reason: 'invalid preview chat'}); }
        if (previews.size >= 64 && !previews.has(id))
          return fire({ch: 'ws', id, dir: 'close', code: 1013, reason: 'Too many open development preview streams'});
      }
      const old = channels.get(id);
      channels.delete(id);
      previews.delete(id);
      old?.close(1000, 'replaced');
      const local = previewChat === undefined ? deps.openLocal(path) : deps.openPreview!(previewChat, preview![2]!);
      if (previewChat !== undefined) previews.add(id);
      channels.set(id, local);
      const chat = path.match(CHAT_SOCKET)?.[1];
      if (chat) chatOf.set(id, decodeURIComponent(chat)); else chatOf.delete(id);
      local.onMessage(message => {
        if (channels.get(id) !== local) return;
        let parsed: unknown;
        try { parsed = JSON.parse(message); }
        catch { parsed = message; }
        try {
          const sent = deliver({ch: 'ws', id, dir: 'frame', payload: parsed});
          if (sent && typeof (sent as Promise<unknown>).then === 'function') (sent as Promise<unknown>).catch(() => {});
          return sent;
        } catch (error) {
          // A frame too large for the sealed route never spent its nonce (sealed-session.ts). Close only this channel;
          // the peer's next frame must still verify.
          log('[RemoteControl] stream frame could not be sent', {error: error instanceof Error ? error.message : String(error)});
          channels.delete(id);
          chatOf.delete(id);
          previews.delete(id);
          try { fire({ch: 'ws', id, dir: 'close', code: 1011, reason: 'frame too large'}); } catch { /* the peer closes below */ }
          local.close(1011, 'frame too large');
          return undefined;
        }
      });
      local.onClose((code, reason) => {
        if (channels.get(id) !== local) return;
        channels.delete(id);
        chatOf.delete(id);
        previews.delete(id);
        fire({ch: 'ws', id, dir: 'close', code, reason});
      });
    } else if (dir === 'frame') {
      const chat = chatOf.get(id);
      if (chat) for (const timestamp of commandTimestamps(payload)) notePhoneMessage(deps.accountId, chat, timestamp);
      channels.get(id)?.send(JSON.stringify(payload ?? null));
    }
    else if (dir === 'close') {
      const local = channels.get(id);
      channels.delete(id);
      chatOf.delete(id);
      previews.delete(id);
      local?.close(1000, 'client closed');
    }
  }

  return {
    receive(envelope: Envelope) {
      if (envelope.ch === 'rpc' && envelope.dir === 'req') void answer(envelope);
      else if (envelope.ch === 'ws') channel(envelope);
    },
    close() {
      for (const local of channels.values()) local.close(1001, 'remote link closed');
      channels.clear();
      chatOf.clear();
      previews.clear();
    },
  };
}
