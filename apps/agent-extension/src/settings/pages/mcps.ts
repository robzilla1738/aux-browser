import type {PageDefinition} from '../search.ts';
import {t} from '../../strings/t.ts';
import {isPrivateHost} from '../../platform/private-host.ts';

export const MCPS: PageDefinition = {
  page: 'plugins/mcps',
  title: t('Skills & MCPs'),
  terms: ['plugins', 'plugin', 'model context protocol'],
  sections: [
    {title: t('Servers'), fields: []},
    {title: t('Presets'), fields: []},
    {title: t('Coding CLI MCP servers'), fields: [
      {title: t('Sync MCP servers across coding CLIs'), terms: ['import MCP', 'export MCP', 'MCP sync']},
    ]},
  ],
};

export type Auth = {type: 'auto'; clientId?: string} | {type: 'none'} | {type: 'headers'; headers: Record<string, string>};
export type Server = {enabled: boolean; transport: 'stdio'; command: string; args: string[]; env: Record<string, string>} | {enabled: boolean; transport: 'streamable-http'; url: string; auth: Auth};
/** A server's connection as the daemon last found it. `details` is the whole of what a server that couldn't start wrote, when
 * `message` is only its reason line. */
export type Connection = {status: string; authStatus?: string; message?: string; details?: string};
export type Inventory = {tools: {name: string; description?: string}[]; refreshedAt?: string | number};

export const isName = (name: string): boolean => name.length > 0 && name !== '__proto__';

/** Keep the whole label; append a suffix only when the exact name is taken. */
export function uniqueName(wanted: string, taken: readonly string[]): string {
  if (!taken.includes(wanted)) return wanted;
  for (let count = 2; ; count++) {
    const name = `${wanted}_${count}`;
    if (!taken.includes(name)) return name;
  }
}

/** A command line split like a shell: quotes group, a backslash escapes a quote or a space. */
export function splitCommand(line: string): string[] {
  const words: string[] = [];
  let word: string | undefined;
  let quote: string | undefined;
  for (let at = 0; at < line.length; at++) {
    const character = line[at]!;
    if (character === '\\' && /["' ]/.test(line[at + 1] ?? '')) word = (word ?? '') + line[++at];
    else if (quote ? character === quote : character === '"' || character === "'") (quote = quote ? undefined : character), (word ??= '');
    else if (!quote && /\s/.test(character)) word !== undefined && (words.push(word), (word = undefined));
    else word = (word ?? '') + character;
  }
  if (word !== undefined) words.push(word);
  return words;
}

const quoted = (word: string) => (word === '' || /[\s"'\\]/.test(word) ? `"${word.replace(/(["\\])/g, '\\$1')}"` : word);
/** The reverse, for the editor and the row: arguments quoted where needed. */
export const commandLine = (command: string, args: readonly string[]): string => [command, ...args].map(quoted).join(' ');

/** `KEY=value` lines; a line without `=` or a key is an error. */
export function pairs(text: string): Record<string, string> | undefined {
  const lines = text.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  if (lines.some(line => line.indexOf('=') < 1)) return undefined;
  return Object.fromEntries(lines.map(line => [line.slice(0, line.indexOf('=')).trim(), line.slice(line.indexOf('=') + 1)]));
}

export function isServerUrl(url: string): boolean {
  if (!URL.canParse(url)) return false;
  const {protocol, hostname} = new URL(url);
  return protocol === 'https:' || (protocol === 'http:' && isPrivateHost(hostname));
}

export const endpoint = (server: Server): string => (server.transport === 'stdio' ? (server.command ? commandLine(server.command, server.args) : '') : server.url) || t('No endpoint configured');

/** "N tool(s) cached · <the connection's message, else the endpoint>", the count as a whole phrase per number. */
export function description(server: Server, inventory: Inventory | undefined, connection: Connection | undefined): string {
  const count = inventory?.tools.length ?? 0;
  const cached = count === 1 ? t('1 tool cached') : t('{1} tools cached', count);
  return `${cached} · ${connection?.message || endpoint(server)}`;
}

/** The connection a server's row shows: an HTTP server's, whatever it is; a local server's only when it failed, since its row
 * has no connect actions and a local server that works needs no mark. */
export const rowConnection = (server: Server, connection: Connection | undefined): Connection | undefined =>
  server.transport === 'streamable-http' || connection?.status === 'invalid_server' || connection?.status === 'unreachable' ? connection : undefined;

/** The status mark of a server's row: its tooltip and colour, or nothing to show. */
export function statusMark(connection: Connection | undefined): {label: string; colour: 'emerald' | 'amber' | 'red' | 'muted'} | undefined {
  if (!connection) return undefined;
  if (connection.status === 'connected') return connection.authStatus === 'required' ? {label: t('Connected · Auth required'), colour: 'amber'} : {label: t('Connected'), colour: 'emerald'};
  if (connection.status === 'invalid_server') return {label: t('Invalid server'), colour: 'red'};
  if (connection.status === 'unreachable') return {label: t('Unreachable'), colour: 'red'};
  return {label: connection.status === 'connecting' ? t('Connecting') : t('Not connected'), colour: 'muted'};
}

/** The menu's first item for an HTTP server, by state. */
/** The menu's words, which are also the actions' names. */
export const ACTION_WORDS: Record<'Authorize' | 'Connect' | 'Cancel' | 'Reconnect' | 'Retry' | 'Disconnect' | 'Delete', string> = {Authorize: t('Authorize'), Connect: t('Connect'), Cancel: t('Cancel'), Reconnect: t('Reconnect'), Retry: t('Retry'), Disconnect: t('Disconnect'), Delete: t('Delete')};
export const REMOVE_QUESTIONS = {Disconnect: (name: string) => t('Disconnect {1}?', name), Delete: (name: string) => t('Delete {1}?', name)};

export function connectAction(connection: Connection | undefined): 'Authorize' | 'Connect' | 'Cancel' | 'Reconnect' | 'Retry' {
  if (connection?.status === 'connecting') return 'Cancel';
  if (connection?.status === 'connected') return connection.authStatus === 'required' ? 'Authorize' : 'Reconnect';
  return connection?.status === 'unreachable' ? 'Retry' : 'Connect';
}

/** "Disconnect" for an HTTP server signed in to and connected; otherwise "Delete". */
export const removeWord = (server: Server, connection: Connection | undefined): 'Disconnect' | 'Delete' => (server.transport === 'streamable-http' && server.auth.type === 'auto' && connection?.status === 'connected' && connection.authStatus !== 'required' ? 'Disconnect' : 'Delete');

export const canRefresh = (server: Server, connection: Connection | undefined): boolean => server.enabled && (server.transport === 'stdio' || connection?.status === 'connected');

export type Draft = {transport: Server['transport']; name: string; command: string; env: string; url: string; auth: Auth['type']; headers: string; clientId: string; clientSecret: string};
export const NEW_DRAFT: Draft = {transport: 'streamable-http', name: '', command: '', env: '', url: '', auth: 'auto', headers: '', clientId: '', clientSecret: ''};

/** The form for a saved server. Saved secrets never come back, so their values are blank: a blank keeps what is saved. A
 * 1Password reference is no secret and comes back as typed. */
export function draftOf(name: string, server: Server): Draft {
  const blank = (record: Record<string, string>) => Object.entries(record).map(([key, value]) => `${key}=${value}`).join('\n');
  if (server.transport === 'stdio') return {...NEW_DRAFT, transport: 'stdio', name, command: commandLine(server.command, server.args), env: blank(server.env)};
  return {...NEW_DRAFT, name, url: server.url, auth: server.auth.type, headers: server.auth.type === 'headers' ? blank(server.auth.headers) : '', clientId: server.auth.type === 'auto' ? (server.auth.clientId ?? '') : ''};
}

/** What the form still needs before it saves, first missing first. */
export function whyNotValid(draft: Draft): string | undefined {
  if (!isName(draft.name.trim())) return t('Add a name to continue.');
  if (draft.transport === 'stdio') {
    if (!splitCommand(draft.command).length) return t('Add a command to continue.');
    return pairs(draft.env) === undefined ? t('Write each line as KEY=value.') : undefined;
  }
  if (!isServerUrl(draft.url.trim())) return draft.url.trim() ? t('Use an https:// address, or http:// on your own network.') : t('Add the server’s URL to continue.');
  return draft.auth === 'headers' && pairs(draft.headers) === undefined ? t('Write each line as KEY=value.') : undefined;
}
export const isDraftValid = (draft: Draft): boolean => whyNotValid(draft) === undefined;

/** What `mcp.saveServer` is sent for the form; a client secret only when one was typed. */
export function serverOf(draft: Draft, isEnabled = true): {server: Server; clientSecret?: string} {
  if (draft.transport === 'stdio') {
    const [command = '', ...args] = splitCommand(draft.command);
    return {server: {enabled: isEnabled, transport: 'stdio', command, args, env: pairs(draft.env) ?? {}}};
  }
  const auth: Auth = draft.auth === 'headers' ? {type: 'headers', headers: pairs(draft.headers) ?? {}} : draft.auth === 'none' ? {type: 'none'} : {type: 'auto', ...(draft.clientId.trim() ? {clientId: draft.clientId.trim()} : {})};
  return {server: {enabled: isEnabled, transport: 'streamable-http', url: draft.url.trim(), auth}, ...(draft.clientSecret ? {clientSecret: draft.clientSecret} : {})};
}

const sameAddress = (a: string, b: string) => {
  const plain = (url: string) => (URL.canParse(url) ? Object.assign(new URL(url), {hash: ''}).href.replace(/\/$/, '') : url);
  return plain(a) === plain(b);
};
/** A preset is hidden once a saved server matches it: the same address, or the same command and arguments. */
export const isPresetConnected = (preset: Server, saved: readonly Server[]): boolean =>
  saved.some(server => (preset.transport === 'stdio' ? server.transport === 'stdio' && commandLine(server.command, server.args) === commandLine(preset.command, preset.args) : server.transport === 'streamable-http' && sameAddress(server.url, preset.url)));


export type Preset = {name: string; description: string; server: Server};
export const PRESETS: readonly Preset[] = [
  {name: 'Granola', description: t('Search meeting notes.'), server: {enabled: true, transport: 'streamable-http', url: 'https://mcp.granola.ai/mcp', auth: {type: 'auto'}}},
  {name: 'Figma', description: t('Use Figma designs in Aux after turning on the local server in Figma Desktop.'), server: {enabled: true, transport: 'streamable-http', url: 'http://127.0.0.1:3845/mcp', auth: {type: 'none'}}},
  {name: 'Blender', description: t('Build and edit 3D scenes with uv installed and the Blender MCP add-on active in Blender.'), server: {enabled: true, transport: 'stdio', command: 'uvx', args: ['blender-mcp'], env: {}}},
];
/** The presets not yet saved as a server. */
export const offeredPresets = (saved: readonly Server[]): Preset[] => PRESETS.filter(preset => !isPresetConnected(preset.server, saved));
