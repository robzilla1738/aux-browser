// Settings › Projects: saved SSH hosts management (add, edit, test, disconnect, delete)
// and ~/.ssh/config discovery. Zero clutter when empty: one quiet action row.
import {Plus, SquareTerminal} from 'lucide-react';
import {useCallback, useEffect, useState} from 'react';
import {t} from '../../strings/t.ts';
import type {Env} from '../env.ts';
import {Confirm, Dialog, Group, Row, RowMenu, Section, Select, Spinner, Switch} from '../kit/Kit.tsx';
import {messageOf} from '../toasts.ts';

export interface SshHostRecord {
  id: string;
  name: string;
  host: string;
  user?: string;
  port?: number;
  identityFile?: string;
  proxyJump?: string;
  defaultPath?: string;
  controlPersistSeconds?: number;
}

export interface DiscoveredSshConfigHost {
  alias: string;
  hostName?: string;
  user?: string;
  port?: number;
  identityFile?: string;
  proxyJump?: string;
  source: 'ssh-config';
}

export interface SshHostsInventory {
  hosts: SshHostRecord[];
  bindings: Record<string, {projectId: string; hostId: string; remotePath: string}>;
  forwards: {id: string; hostId: string; mode: 'local' | 'socks5'; localPort: number; remotePort?: number; previewUrl: string}[];
  connectedHostIds: string[];
  configHosts?: DiscoveredSshConfigHost[];
}

/** A key in Aux that a coding agent's CLI on the host can use instead of a sign-in there (daemon ssh/host-agents.ts). */
export interface SshHostKey {
  provider: string;
  name: string;
  product: string;
  on: boolean;
}

interface HostFormState {
  name: string;
  host: string;
  user: string;
  port: string;
  defaultPath: string;
  identityFile: string;
  proxyJump: string;
  controlPersistSeconds: string;
}

function initialForm(host?: SshHostRecord): HostFormState {
  return {
    name: host?.name ?? '',
    host: host?.host ?? '',
    user: host?.user ?? '',
    port: host?.port ? String(host.port) : '',
    defaultPath: host?.defaultPath ?? '',
    identityFile: host?.identityFile ?? '',
    proxyJump: host?.proxyJump ?? '',
    controlPersistSeconds: host?.controlPersistSeconds !== undefined ? String(host.controlPersistSeconds) : '300',
  };
}

export function SshHostDialog({env, editing, configHosts = [], onClose, onSaved}: {
  env: Pick<Env, 'daemon'>;
  editing?: SshHostRecord;
  configHosts?: readonly DiscoveredSshConfigHost[];
  onClose(): void;
  onSaved(host: SshHostRecord): void;
}) {
  const [form, setForm] = useState<HostFormState>(() => initialForm(editing));
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState('');

  const set = (key: keyof HostFormState, value: string) => {
    setForm(current => ({...current, [key]: value}));
    setFailure('');
  };

  const applyConfigHost = (alias: string) => {
    const found = configHosts.find(item => item.alias === alias);
    if (!found) return;
    setForm(current => ({
      ...current,
      name: current.name || found.alias,
      host: found.alias,
      user: found.user ?? current.user,
      port: found.port ? String(found.port) : current.port,
      identityFile: found.identityFile ?? current.identityFile,
      proxyJump: found.proxyJump ?? current.proxyJump,
    }));
  };

  const parsedPort = form.port.trim() ? Number(form.port.trim()) : undefined;
  const parsedPersist = form.controlPersistSeconds.trim() ? Number(form.controlPersistSeconds.trim()) : undefined;
  const portValid = parsedPort === undefined || (Number.isInteger(parsedPort) && parsedPort >= 1 && parsedPort <= 65535);
  const persistValid = parsedPersist === undefined || (Number.isInteger(parsedPersist) && parsedPersist >= 0 && parsedPersist <= 86_400);
  const canSubmit = !busy && form.name.trim().length > 0 && form.host.trim().length > 0 && portValid && persistValid;

  const save = async () => {
    if (!canSubmit) return;
    setBusy(true);
    setFailure('');
    try {
      const {accountId} = await env.daemon.binding();
      const reply = (await env.daemon.mutate('code.sshSaveHost', {
        accountId,
        ...(editing ? {id: editing.id} : {}),
        name: form.name.trim(),
        host: form.host.trim(),
        ...(form.user.trim() ? {user: form.user.trim()} : {}),
        ...(parsedPort !== undefined ? {port: parsedPort} : {}),
        ...(form.defaultPath.trim() ? {defaultPath: form.defaultPath.trim()} : {}),
        ...(form.identityFile.trim() ? {identityFile: form.identityFile.trim()} : {}),
        ...(form.proxyJump.trim() ? {proxyJump: form.proxyJump.trim()} : {}),
        ...(parsedPersist !== undefined ? {controlPersistSeconds: parsedPersist} : {}),
      })) as {host: SshHostRecord};
      onSaved(reply.host);
      onClose();
    } catch (error) {
      setFailure(messageOf(error) || t('Could not save SSH host.'));
      setBusy(false);
    }
  };

  return (
    <Dialog
      title={editing ? t('Edit SSH host') : t('Add SSH host')}
      isOpen
      width={480}
      canDismiss={!busy}
      onClose={onClose}
      error={failure || (!portValid ? t('SSH port must be between 1 and 65535.') : !persistValid ? t('Keep-alive seconds must be between 0 and 86400.') : undefined)}
      footer={
        <>
          <button type="button" className="kit-button kit-button--secondary" disabled={busy} onClick={onClose}>
            {t('Cancel')}
          </button>
          <button type="button" className="kit-button kit-button--default" disabled={!canSubmit} onClick={() => void save()}>
            {busy ? <Spinner /> : null}
            {editing ? t('Save') : t('Add host')}
          </button>
        </>
      }
    >
      <div className="settings-form">
        {!editing && configHosts.length > 0 ? (
          <label className="settings-field">
            <span>{t('Fill from ~/.ssh/config')}</span>
            <Select
              label={t('Fill from ~/.ssh/config')}
              value={undefined}
              placeholder={t('Choose an SSH config alias…')}
              isDisabled={busy}
              options={configHosts.map(item => ({
                value: item.alias,
                label: item.hostName && item.hostName !== item.alias ? `${item.alias} (${item.hostName})` : item.alias,
              }))}
              onChange={applyConfigHost}
            />
          </label>
        ) : null}
        <label className="settings-field">
          <span>{t('Name')}</span>
          <input
            className="kit-input"
            aria-label={t('SSH host name')}
            placeholder={t('e.g. GPU Box or Mac Studio')}
            autoFocus
            disabled={busy}
            maxLength={80}
            value={form.name}
            onChange={event => set('name', event.target.value)}
          />
        </label>
        <div className="ssh-form-grid">
          <label className="settings-field">
            <span>{t('Host or alias')}</span>
            <input
              className="kit-input"
              dir="ltr"
              aria-label={t('Host or alias')}
              placeholder={t('e.g. dev-box or 100.64.0.12')}
              disabled={busy}
              maxLength={253}
              value={form.host}
              onChange={event => set('host', event.target.value)}
            />
          </label>
          <label className="settings-field">
            <span>{t('Port')}</span>
            <input
              className="kit-input"
              dir="ltr"
              type="number"
              min={1}
              max={65535}
              aria-label={t('Port')}
              placeholder="22"
              disabled={busy}
              value={form.port}
              onChange={event => set('port', event.target.value)}
            />
          </label>
        </div>
        <div className="ssh-form-grid">
          <label className="settings-field">
            <span>{t('Username')}</span>
            <input
              className="kit-input"
              dir="ltr"
              aria-label={t('Username')}
              placeholder={t('Optional')}
              disabled={busy}
              maxLength={128}
              value={form.user}
              onChange={event => set('user', event.target.value)}
            />
          </label>
          <label className="settings-field">
            <span>{t('Default remote folder')}</span>
            <input
              className="kit-input"
              dir="ltr"
              aria-label={t('Default remote folder')}
              placeholder="~/code"
              disabled={busy}
              maxLength={4096}
              value={form.defaultPath}
              onChange={event => set('defaultPath', event.target.value)}
            />
          </label>
        </div>
        <div className="ssh-form-grid">
          <label className="settings-field">
            <span>{t('Identity file')}</span>
            <input
              className="kit-input"
              dir="ltr"
              aria-label={t('Identity file')}
              placeholder="~/.ssh/id_ed25519"
              disabled={busy}
              maxLength={1024}
              value={form.identityFile}
              onChange={event => set('identityFile', event.target.value)}
            />
          </label>
          <label className="settings-field">
            <span>{t('Jump host')}</span>
            <input
              className="kit-input"
              dir="ltr"
              aria-label={t('Jump host')}
              placeholder={t('Optional ProxyJump')}
              disabled={busy}
              maxLength={512}
              value={form.proxyJump}
              onChange={event => set('proxyJump', event.target.value)}
            />
          </label>
        </div>
      </div>
    </Dialog>
  );
}

export function SshHostsSection({env}: {env: Env}) {
  const {daemon, toaster} = env;
  const [inventory, setInventory] = useState<SshHostsInventory>();
  const [dialog, setDialog] = useState<'add' | SshHostRecord>();
  const [testingId, setTestingId] = useState<string>();
  const [deleting, setDeleting] = useState<SshHostRecord>();
  const [keys, setKeys] = useState<Record<string, SshHostKey[]>>({});

  const load = useCallback(async () => {
    try {
      const {accountId} = await daemon.binding();
      const data = (await daemon.query('code.sshHosts', {accountId, includeConfig: true})) as SshHostsInventory;
      setInventory(data);
    } catch {
      setInventory(current => current ?? {hosts: [], bindings: {}, forwards: [], connectedHostIds: [], configHosts: []});
    }
  }, [daemon]);

  useEffect(() => { void load(); }, [load]);

  // Each host's key choices: only keys the person has in Aux, each off until they turn it on for that host.
  const hostIds = (inventory?.hosts ?? []).map(host => host.id).join('\0');
  useEffect(() => {
    let isLive = true;
    void (async () => {
      const {accountId} = await daemon.binding();
      const read = await Promise.all((inventory?.hosts ?? []).map(async host => [host.id, ((await daemon.query('code.sshHostKeys', {accountId, hostId: host.id}).catch(() => ({keys: []}))) as {keys: SshHostKey[]}).keys] as const));
      if (isLive) setKeys(Object.fromEntries(read));
    })();
    return () => void (isLive = false);
  }, [daemon, hostIds]);

  const turnKey = async (host: SshHostRecord, key: SshHostKey, on: boolean) => {
    const set = (value: boolean) => setKeys(current => ({...current, [host.id]: (current[host.id] ?? []).map(each => (each.provider === key.provider ? {...each, on: value} : each))}));
    set(on);
    try {
      const {accountId} = await daemon.binding();
      await daemon.mutate('code.sshSetHostKey', {accountId, hostId: host.id, provider: key.provider, on});
    } catch (error) {
      set(!on);
      toaster.show({kind: 'error', title: messageOf(error) || t('Could not change this setting.')});
    }
  };

  const hosts = inventory?.hosts ?? [];
  const connected = new Set(inventory?.connectedHostIds ?? []);

  const testHost = async (host: SshHostRecord) => {
    setTestingId(host.id);
    try {
      const {accountId} = await daemon.binding();
      const probe = (await daemon.mutate('code.sshTestHost', {accountId, hostId: host.id})) as {
        ok: boolean; latencyMs: number; os?: string; hostname?: string; error?: string;
      };
      if (probe.ok) {
        const detail = [probe.os, `${probe.latencyMs} ms`].filter(Boolean).join(' · ');
        toaster.show({kind: 'success', title: t('Connected to {1}', host.name), description: detail});
      } else {
        toaster.show({kind: 'error', title: t('Could not connect to {1}', host.name), description: probe.error});
      }
      void load();
    } catch (error) {
      toaster.show({kind: 'error', title: messageOf(error) || t('Could not test SSH connection.')});
    } finally {
      setTestingId(undefined);
    }
  };

  const disconnect = async (host: SshHostRecord) => {
    try {
      const {accountId} = await daemon.binding();
      await daemon.mutate('code.sshDisconnect', {accountId, hostId: host.id});
      toaster.show({kind: 'success', title: t('Disconnected from {1}', host.name)});
      void load();
    } catch (error) {
      toaster.show({kind: 'error', title: messageOf(error) || t('Could not disconnect SSH host.')});
    }
  };

  const remove = async (host: SshHostRecord) => {
    try {
      const {accountId} = await daemon.binding();
      await daemon.mutate('code.sshDeleteHost', {accountId, hostId: host.id});
      toaster.show({kind: 'success', title: t('Removed {1}', host.name)});
      void load();
    } catch (error) {
      toaster.show({kind: 'error', title: messageOf(error) || t('Could not remove SSH host.')});
    }
  };

  const destinationLabel = (host: SshHostRecord) => {
    const base = host.user ? `${host.user}@${host.host}` : host.host;
    return host.port && host.port !== 22 ? `${base}:${host.port}` : base;
  };

  return (
    <Section title={t('SSH hosts')}>
      {Object.values(keys).some(list => list.length) ? <p className="settings-section__description">{t('With a key off, those chats use the coding agent’s own sign-in on the host.')}</p> : null}
      <Group>
        {hosts.map(host => {
          const isConnected = connected.has(host.id);
          const isTesting = testingId === host.id;
          return (
            <div key={host.id} className="settings-row">
              <div className="settings-row__label">
                <span className="settings-row__title ssh-host-row__title">
                  <SquareTerminal size={15} strokeWidth={1.75} aria-hidden />
                  <span>{host.name}</span>
                  {isConnected ? <span className="ssh-host-row__status">{t('Connected')}</span> : null}
                </span>
                <span className="settings-row__description">
                  <bdi dir="ltr">{destinationLabel(host)}</bdi>
                  {host.defaultPath ? (
                    <>
                      {' · '}
                      <bdi dir="ltr">{host.defaultPath}</bdi>
                    </>
                  ) : null}
                </span>
              </div>
              <div className="ssh-host-row__actions">
                <button
                  type="button"
                  className="kit-button kit-button--outline kit-button--sm"
                  disabled={isTesting}
                  onClick={() => void testHost(host)}
                >
                  {isTesting ? <Spinner /> : <SquareTerminal size={14} strokeWidth={1.75} aria-hidden />}
                  {t('Test')}
                </button>
                <RowMenu
                  label={t('{1} actions', host.name)}
                  width={176}
                  actions={[
                    {label: t('Edit'), onPress: () => setDialog(host)},
                    ...(isConnected ? [{label: t('Disconnect'), onPress: () => void disconnect(host)}] : []),
                    {label: t('Remove'), isDestructive: true, onPress: () => setDeleting(host)},
                  ]}
                />
              </div>
            </div>
          );
        }).flatMap((row, index) => {
          // A key Aux sends only to a host the person chose, said plainly beside the switch.
          const host = hosts[index]!;
          return [row, ...(keys[host.id] ?? []).map(key => {
            const title = t('Use my {1} key on {2}', key.name, host.name);
            return (
              <Row key={`${host.id}:${key.provider}`} title={title}
                description={t('Sent for {1} chats there; not saved on the host.', key.product)}>
                <Switch label={title} isOn={key.on} onChange={on => void turnKey(host, key, on)} />
              </Row>
            );
          })];
        })}
        <button type="button" className="settings-row settings-row--pressable settings-row--action" onClick={() => setDialog('add')}>
          <Plus size={16} strokeWidth={1.75} aria-hidden />
          <span className="settings-row__title" data-settings-field={t('Add SSH host')}>
            {t('Add SSH host')}
          </span>
        </button>
      </Group>
      {dialog ? (
        <SshHostDialog
          env={env}
          editing={dialog === 'add' ? undefined : dialog}
          configHosts={inventory?.configHosts ?? []}
          onClose={() => setDialog(undefined)}
          onSaved={() => void load()}
        />
      ) : null}
      <Confirm
        question={deleting ? {
          title: t('Remove SSH host?'),
          description: t('This disconnects active SSH sessions and port forwards for {1}.', deleting.name),
          action: t('Remove'),
        } : undefined}
        onAnswer={confirmed => {
          const target = deleting;
          setDeleting(undefined);
          if (confirmed && target) void remove(target);
        }}
      />
    </Section>
  );
}
