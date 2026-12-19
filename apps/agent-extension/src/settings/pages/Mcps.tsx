import dayjs from 'dayjs';
import relativeTime from 'dayjs/plugin/relativeTime.js';
import {Info, Plug, Plus} from 'lucide-react';
import {useEffect, useState} from 'react';
import {useSlice, type Env} from '../env.ts';
import {Confirm, Dialog, RowMenu, Section, Select, Spinner, Switch} from '../kit/Kit.tsx';
import {messageOf} from '../toasts.ts';
import {ACTION_WORDS, canRefresh, connectAction, REMOVE_QUESTIONS, description, draftOf, rowConnection, isDraftValid, whyNotValid, NEW_DRAFT, removeWord, serverOf, statusMark, uniqueName, type Connection, type Draft, type Inventory, type Server, offeredPresets, type Preset} from './mcps.ts';
import {isReference, keyPlaceholder} from './connect.ts';
import {PluginsPage} from './Skills.tsx';
import {t} from '../../strings/t.ts';

dayjs.extend(relativeTime);
type McpSettings = {servers?: Record<string, Server>; inventories?: Record<string, Inventory>};
type Reply = {settings: Record<string, unknown>; credentialError?: string; connection?: Connection};
const TRANSPORTS = [
  {value: 'stdio', label: t('Local stdio')},
  {value: 'streamable-http', label: t('Streamable HTTP')},
] as const;
const AUTHS = [
  {value: 'auto', label: t('Auto')},
  {value: 'none', label: t('No auth')},
  {value: 'headers', label: t('Request headers')},
] as const;
const SECRET_NOTE = t('Saved values are hidden. Leave one blank to keep it.');

function ServerDialog({editing, taken, isSaving, failure, onSave, onClose}: {editing: {name: string; server: Server} | undefined; taken: string[]; isSaving: boolean; failure: string; onSave(name: string, draft: Draft): void; onClose(): void}) {
  const [draft, setDraft] = useState<Draft>(() => (editing ? draftOf(editing.name, editing.server) : NEW_DRAFT));
  const set = (change: Partial<Draft>) => setDraft({...draft, ...change});
  const row = (label: string, control: React.ReactNode, isTop = false) => (
    <>
      <span className={isTop ? 'settings-grid__label settings-grid__label--top' : 'settings-grid__label'}>{label}</span>
      {control}
    </>
  );
  return (
    <Dialog
      title={editing ? t('Edit MCP server') : t('Create MCP server')}
      description={editing ? t('Update the MCP server used by new browser sessions.') : t('Add an MCP server to expose its tools in new browser sessions.')}
      isOpen
      canDismiss={!isSaving}
      onClose={onClose}
      width={512}
      error={failure}
      why={isSaving ? undefined : whyNotValid(draft)}
      footer={
        <>
          <button type="button" className="kit-button kit-button--secondary" disabled={isSaving} onClick={onClose}>
            {t('Cancel')}
          </button>
          <button type="button" className="kit-button kit-button--default" disabled={!isDraftValid(draft) || isSaving} onClick={() => onSave(uniqueName(editing?.name === draft.name ? draft.name : draft.name.trim(), taken), draft)}>
            {isSaving ? <Spinner /> : null}
            {editing ? t('Save') : t('Add')}
          </button>
        </>
      }
    >
      <div className="settings-grid">
        {row(t('Transport'), <Select label={t('Transport')} value={draft.transport} options={TRANSPORTS} onChange={transport => set({transport})} />)}
        {row(t('Name'), <input className="kit-input" aria-label={t('Name')} placeholder="e.g. Granola" value={draft.name} onChange={event => set({name: event.target.value})} />)}
        {draft.transport === 'stdio' ? (
          <>
            {row(t('Command'), <input dir="ltr" className="kit-input" aria-label={t('Command')} placeholder="npx -y @example/mcp-server" value={draft.command} onChange={event => set({command: event.target.value})} />)}
            {row(t('Env'), <textarea dir="ltr" className="kit-input settings-textarea settings-textarea--mono" aria-label={t('Env')} title={SECRET_NOTE} placeholder={t('TOKEN=value\nAPI_KEY=op://vault/item/field')} value={draft.env} onChange={event => set({env: event.target.value})} />, true)}
          </>
        ) : (
          <>
            {row('URL', <input dir="ltr" className="kit-input" aria-label="URL" placeholder="https://mcp.example.com/mcp" value={draft.url} onChange={event => set({url: event.target.value})} />)}
            {row(t('Authentication'), <Select label={t('Authentication')} value={draft.auth} options={AUTHS} onChange={auth => set({auth})} />)}
            {draft.auth === 'headers' ? row(t('Headers'), <textarea dir="ltr" className="kit-input settings-textarea settings-textarea--mono" aria-label={t('Headers')} title={SECRET_NOTE} placeholder={t('Authorization=Bearer op://vault/item/field')} value={draft.headers} onChange={event => set({headers: event.target.value})} />, true) : null}
          </>
        )}
      </div>
      {draft.transport === 'streamable-http' && draft.auth === 'auto' ? (
        <details className="settings-advanced">
          <summary>{t('Advanced settings')}</summary>
          <div className="settings-grid">
            {row(t('Client ID'), <input dir="ltr" className="kit-input" aria-label={t('Client ID')} value={draft.clientId} onChange={event => set({clientId: event.target.value})} />)}
            {row(t('Client Secret'), <input dir="ltr" className="kit-input" type={isReference(draft.clientSecret) ? 'text' : 'password'} autoComplete="off" spellCheck={false} aria-label={t('Client Secret')} placeholder={editing ? t('Leave blank to keep existing') : keyPlaceholder(t('Client Secret'))} value={draft.clientSecret} onChange={event => set({clientSecret: event.target.value})} />)}
          </div>
        </details>
      ) : null}
    </Dialog>
  );
}

export function Mcps({env}: {env: Env}) {
  const {daemon, toaster} = env;
  const mcp = (useSlice(env.settings.settings)?.mcp ?? {}) as McpSettings;
  const servers = mcp.servers ?? {};
  const [connections, setConnections] = useState<Record<string, Connection>>({});
  const [busy, setBusy] = useState<string>();
  const [editing, setEditing] = useState<{name: string; server: Server} | 'new'>();
  const [isSaving, setSaving] = useState(false);
  const [saveFailure, setSaveFailure] = useState('');
  const [removing, setRemoving] = useState<string>();
  const [viewing, setViewing] = useState<string>();
  const account = async () => ({accountId: (await daemon.binding()).accountId});
  const names = JSON.stringify(Object.keys(servers));
  const connectingNames = JSON.stringify(Object.entries(connections).filter(([, connection]) => connection.status === 'connecting').map(([name]) => name));

  const readStatus = async (name: string) => {
    const connection = (await daemon.query('mcp.connectionStatus', {...(await account()), name}).catch(() => undefined)) as Connection | undefined;
    if (connection) setConnections(before => ({...before, [name]: connection}));
    return connection;
  };
  // Each server's status, asked again every second while it is connecting: a local server's says why it couldn't start.
  useEffect(() => {
    let isCurrent = true;
    const follow = async (name: string) => {
      const connection = await readStatus(name);
      if (isCurrent && connection?.status === 'connecting') setTimeout(() => (isCurrent ? void follow(name) : undefined), 1_000);
    };
    for (const name of JSON.parse(names) as string[]) void follow(name);
    return () => void (isCurrent = false);
  }, [names, connectingNames]);

  /** A change that replies with the settings: they replace the cached ones, and a credential error is a warning. A
   * failure is toasted, or told to `say` by a dialog that is open over the page. */
  const change = async (procedure: string, input: object, failure: string, say: (message: string) => void = title => toaster.show({kind: 'error', title})) => {
    const reply = (await daemon.mutate(procedure, {...(await account()), ...input}).catch(error => say(messageOf(error) || failure))) as Reply | undefined;
    if (!reply) return false;
    env.settings.replace(reply.settings);
    // A save checks the server: what it found is the row's, a local server that couldn't start with its reason.
    const name = (input as {name?: unknown}).name;
    if (reply.connection && typeof name === 'string') setConnections(before => ({...before, [name]: reply.connection!}));
    if (reply.credentialError) toaster.show({kind: 'warning', title: reply.credentialError});
    return true;
  };
  /** Connects a server; settles true when it is connected or still connecting. */
  const connect = async (name: string): Promise<boolean> => {
    setBusy(name);
    let isConnected = false;
    try {
      const started = (await daemon.mutate('mcp.connect', {...(await account()), name})) as Reply & {connection: Connection & {authorizationUrl?: string}};
      env.settings.replace(started.settings);
      setConnections(before => ({...before, [name]: started.connection}));
      if (started.connection.authorizationUrl) await env.openPopup(started.connection.authorizationUrl);
      const settled = await readStatus(name);
      isConnected = settled?.status === 'connected' || settled?.status === 'connecting';
      if (settled?.status === 'connected') await env.settings.load();
      if (settled && !isConnected) toaster.show({kind: 'error', title: t('Could not connect to {1}', name), ...(settled.message ? {description: settled.message} : {})});
    } catch (error) {
      toaster.show({kind: 'error', title: t('Could not start authentication.'), description: messageOf(error)});
    }
    setBusy(undefined);
    return isConnected;
  };
  /** A preset (7): saved under a free name and connected; a first connection that fails leaves nothing behind. */
  const addPreset = async (preset: Preset) => {
    const name = uniqueName(preset.name, Object.keys(servers));
    setBusy(preset.name);
    const isSaved = await change('mcp.saveServer', {name, server: preset.server}, t('Could not prepare {1}.', preset.name));
    setBusy(undefined);
    if (!isSaved || preset.server.transport === 'stdio') return;
    if (!(await connect(name))) await change('mcp.deleteServer', {name}, t('Could not clean up {1}.', preset.name));
  };
  const presets = offeredPresets(Object.values(servers));
  const removingServer = removing ? servers[removing] : undefined;
  const removingWord = removingServer ? removeWord(removingServer, connections[removing ?? '']) : undefined;
  const act = async (name: string, procedure: string, input: object, done: string | undefined, failure: string) => {
    setBusy(name);
    try {
      await daemon.mutate(procedure, {...(await account()), name, ...input});
      if (done) toaster.show({kind: 'success', title: done});
      await env.settings.load();
    } catch (error) {
      toaster.show({kind: 'error', title: failure, description: messageOf(error)});
    }
    // A server turned on is checked: the row shows what the check found, why it couldn't start included.
    if (procedure === 'mcp.setEnabled') await readStatus(name);
    setBusy(undefined);
  };
  const save = async (name: string, draft: Draft) => {
    setSaveFailure('');
    setSaving(true);
    const previousName = editing !== 'new' && editing ? editing.name : undefined;
    const {server, clientSecret} = serverOf(draft, previousName ? servers[previousName]!.enabled : true);
    const isSaved = await change('mcp.saveServer', {name, ...(previousName && previousName !== name ? {previousName} : {}), server, ...(clientSecret ? {clientSecret} : {})}, t('Could not save or connect MCP server.'), setSaveFailure);
    setSaving(false);
    if (!isSaved) return;
    setEditing(undefined);
    if (server.enabled && server.transport === 'streamable-http' && server.auth.type === 'auto') void connect(name);
  };

  return (
    <PluginsPage env={env} tab="mcps">
      <Section title={t('Servers')}>
        <div className="settings-note">
          <Info size={16} strokeWidth={1.75} aria-hidden />
          <div>
            <p>{t('You might not need an MCP')}</p>
            <p>
              {t('Aux understands and works with websites without MCPs.')}
              <br />
              {t('Connect an MCP server when you need tools for a desktop app or a faster workflow.')}
            </p>
          </div>
        </div>
        <div className="settings-group">
          {Object.entries(servers).map(([name, server]) => {
            const connection = rowConnection(server, connections[name]);
            const mark = statusMark(connection);
            const first = connectAction(connection);
            const word = removeWord(server, connection);
            return (
              <div key={name} className="settings-row settings-mcp">
                <span className="settings-mcp__tile" aria-hidden>
                  <Plug size={18} strokeWidth={1.75} />
                </span>
                <div className="settings-row__label">
                  <span className="settings-row__title">
                    {name}
                    {mark ? <span className="settings-mcp__mark" data-colour={mark.colour} title={mark.label} role="img" aria-label={mark.label} /> : null}
                  </span>
                  <span className="settings-row__description" {...(connection?.details ? {title: connection.details} : {})}>{description(server, mcp.inventories?.[name], connection)}</span>
                </div>
                {connection?.status === 'connecting' || busy === name ? <Spinner /> : null}
                <Switch label={t('Use {1}', name)} isOn={server.enabled} isDisabled={busy === name} onChange={enabled => void act(name, 'mcp.setEnabled', {enabled}, undefined, t('Could not update MCP server.'))} />
                <RowMenu
                  label={t('{1} actions', name)}
                  actions={[
                    ...(server.transport === 'streamable-http' ? [{label: ACTION_WORDS[first], isDisabled: busy === name, onPress: () => void (first === 'Cancel' ? act(name, 'mcp.cancel', {}, undefined, t('Could not cancel {1}.', name)).then(() => readStatus(name)) : connect(name))}] : []),
                    {label: t('Edit'), onPress: () => setEditing({name, server})},
                    {label: t('Test connection'), isDisabled: busy === name || (server.transport === 'stdio' ? !server.command : !server.url), onPress: () => void act(name, 'mcp.testConnection', {server}, t('Connected to {1}', name), t('Could not connect to {1}', name))},
                    {label: t('View tools'), onPress: () => setViewing(name)},
                    {label: t('Refresh tools'), isDisabled: busy === name || !canRefresh(server, connection), onPress: () => void act(name, 'mcp.refreshTools', {}, undefined, t('Could not refresh {1}.', name))},
                    {label: ACTION_WORDS[word], isDestructive: true, onPress: () => setRemoving(name)},
                  ]}
                />
              </div>
            );
          })}
          <button type="button" className="settings-row settings-row--pressable settings-row--action settings-mcp-connect" onClick={() => setEditing('new')}>
            <Plus size={16} strokeWidth={1.75} aria-hidden />
            <span className="settings-row__title">{t('Connect')}</span>
          </button>
        </div>
      </Section>
      {presets.length ? (
        <Section title={t('Presets')}>
          <div className="settings-group">
            {presets.map(preset => (
              <div key={preset.name} className="settings-row settings-preset">
                { }
                <span className="settings-mcp__tile settings-preset__letter" aria-hidden>
                  {preset.name.charAt(0)}
                </span>
                <span className="settings-row__label">
                  <span className="settings-row__title">{preset.name}</span>
                  <span className="settings-row__description">{preset.description}</span>
                </span>
                <button type="button" className="kit-button kit-button--secondary kit-button--icon" aria-label={busy === preset.name ? t('Connecting {1}', preset.name) : t('Connect {1}', preset.name)} title={t('Connect {1}', preset.name)} disabled={busy !== undefined} onClick={() => void addPreset(preset)}>
                  <Plus size={16} strokeWidth={1.75} aria-hidden />
                </button>
              </div>
            ))}
          </div>
        </Section>
      ) : null}
      {editing ? <ServerDialog editing={editing === 'new' ? undefined : editing} taken={Object.keys(servers).filter(name => editing === 'new' || name !== editing.name)} isSaving={isSaving} failure={saveFailure} onSave={(name, draft) => void save(name, draft)} onClose={() => (setSaveFailure(''), setEditing(undefined))} /> : null}
      <Dialog title={t('{1} tools', viewing ?? '')} {...(viewing && mcp.inventories?.[viewing]?.refreshedAt ? {description: t('Refreshed {1}', dayjs(mcp.inventories[viewing]!.refreshedAt).fromNow())} : {})} isOpen={viewing !== undefined} onClose={() => setViewing(undefined)} width={512} footer={<button type="button" className="kit-button kit-button--secondary" onClick={() => setViewing(undefined)}>{t('Done')}</button>}>
        {viewing && mcp.inventories?.[viewing]?.tools.length ? (
          <ul className="settings-tools">
            {mcp.inventories[viewing]!.tools.map(tool => (
              <li key={tool.name}>
                <strong>{tool.name}</strong>
                <span>{tool.description || t('No description provided.')}</span>
              </li>
            ))}
          </ul>
        ) : (
          <p className="settings-tools__none">{t('No tools cached yet.')}</p>
        )}
      </Dialog>
      <Confirm
        question={removing && removingWord ? {title: REMOVE_QUESTIONS[removingWord](removing), description: t('Removing the server disconnects it. New browser sessions won’t have its tools.'), action: ACTION_WORDS[removingWord]} : undefined}
        onAnswer={isConfirmed => {
          if (isConfirmed && removing) void change('mcp.deleteServer', {name: removing}, removingWord === 'Disconnect' ? t('Could not disconnect MCP server.') : t('Could not delete MCP server.'));
          setRemoving(undefined);
        }}
      />
    </PluginsPage>
  );
}
