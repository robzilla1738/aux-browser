// A Project on an SSH host: the host, a test of it, and its folders to choose the Project's from.
// Nothing is made on the host or on this Mac until the Project is created; its chats then work in that folder there.
import {AlertCircle, ArrowUp, Folder, GitBranch, Plus} from 'lucide-react';
import {useEffect, useRef, useState, type KeyboardEvent} from 'react';
import {t} from '../../strings/t.ts';
import type {Env} from '../env.ts';
import {Select, Skeleton, Spinner} from '../kit/Kit.tsx';
import {messageOf} from '../toasts.ts';
import {SshHostDialog, type DiscoveredSshConfigHost, type SshHostRecord, type SshHostsInventory} from './SshHostsSection.tsx';

type Probe = {ok: boolean; latencyMs: number; os?: string; arch?: string; error?: string; failure?: {kind: string; message: string}};
type Listing = {path: string; home: string; parent: string | null; folders: {name: string; git: boolean}[]};
type Load<Value> = {state: 'idle'} | {state: 'loading'} | {state: 'failed'; message: string} | {state: 'done'; value: Value};

/** What the dialog creates from: the host and the folder now open there, once the host answered. */
export type SshLocation = {hostId: string; path: string} | undefined;

const hostLabel = (host: SshHostRecord) => host.user ? `${host.name} (${host.user}@${host.host})` : `${host.name} (${host.host})`;

/** One row saying why the host can't be used, in ssh's own words, with Retry. */
function Failure({title, message, onRetry}: {title: string; message: string; onRetry(): void}) {
  return (
    <div className="ssh-location__failure" role="alert">
      <AlertCircle size={16} strokeWidth={1.75} aria-hidden />
      <span><strong>{title}</strong><code dir="ltr">{message}</code></span>
      <button type="button" className="kit-button kit-button--outline kit-button--sm" onClick={onRetry}>{t('Retry')}</button>
    </div>
  );
}

/** `initial`: the folder shown first, on its host (a Project's own, when its folder changes). */
export function SshProjectLocation({env, busy, initial, onChange, onFolderName}: {
  env: Pick<Env, 'daemon' | 'bridge'>; busy: boolean; initial?: {hostId: string; path: string} | undefined; onChange(location: SshLocation): void; onFolderName?(name: string): void;
}) {
  const [hosts, setHosts] = useState<SshHostRecord[]>();
  const [configHosts, setConfigHosts] = useState<DiscoveredSshConfigHost[]>([]);
  const [hostId, setHostId] = useState<string>();
  const [probe, setProbe] = useState<Load<Probe>>({state: 'idle'});
  const [listing, setListing] = useState<Load<Listing>>({state: 'idle'});
  const [typed, setTyped] = useState('');
  const [addingHost, setAddingHost] = useState(false);
  const asked = useRef(0);
  const host = hosts?.find(each => each.id === hostId);

  useEffect(() => {
    let active = true;
    void env.daemon.binding()
      .then(({accountId}) => env.daemon.query('code.sshHosts', {accountId, includeConfig: true}))
      .then(reply => {
        if (!active) return;
        const inventory = reply as SshHostsInventory;
        setHosts(inventory.hosts ?? []);
        setConfigHosts(inventory.configHosts ?? []);
        setHostId(current => current ?? inventory.hosts?.find(each => each.id === initial?.hostId)?.id ?? inventory.hosts?.[0]?.id);
      }, error => active && setProbe({state: 'failed', message: messageOf(error) || t('Could not load SSH hosts.')}));
    return () => { active = false; };
  }, [env.daemon]);

  const open = async (folder: string | undefined, id = hostId) => {
    if (!id) return;
    const ask = ++asked.current;
    setListing({state: 'loading'});
    try {
      const {accountId} = await env.daemon.binding();
      const value = await env.daemon.query('code.sshBrowseFolders', {accountId, hostId: id, ...folder ? {path: folder} : {}}) as Listing;
      if (ask !== asked.current) return;
      setListing({state: 'done', value});
      setTyped(value.path);
      onFolderName?.(value.path.split('/').at(-1) || value.path);
    } catch (error) {
      if (ask === asked.current) setListing({state: 'failed', message: messageOf(error) || t('Could not open that folder.')});
    }
  };

  // Each host is tested when it's chosen, then its default folder (or home) is opened.
  const test = async (id = hostId) => {
    const chosen = hosts?.find(each => each.id === id);
    if (!id || !chosen) return;
    const ask = ++asked.current;
    setProbe({state: 'loading'});
    setListing({state: 'idle'});
    try {
      const {accountId} = await env.daemon.binding();
      const value = await env.daemon.mutate('code.sshTestHost', {accountId, hostId: id}) as Probe;
      if (ask !== asked.current) return;
      if (!value.ok) return setProbe({state: 'failed', message: value.failure?.message ?? value.error ?? t('The host didn’t answer.')});
      setProbe({state: 'done', value});
      await open((id === initial?.hostId ? initial.path : chosen.defaultPath) || undefined, id);
    } catch (error) {
      if (ask === asked.current) setProbe({state: 'failed', message: messageOf(error) || t('Could not test SSH connection.')});
    }
  };
  useEffect(() => { void test(); }, [hostId, hosts !== undefined]);

  const current = listing.state === 'done' ? listing.value : undefined;
  useEffect(() => { onChange(hostId && current ? {hostId, path: current.path} : undefined); }, [hostId, current?.path]);

  const goTo = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key !== 'Enter' || event.nativeEvent.isComposing) return;
    event.preventDefault();
    if (typed.trim()) void open(typed.trim());
  };

  return (
    <fieldset className="project-sources ssh-location" disabled={busy}>
      <legend>{t('SSH host')}</legend>
      <div className="project-ssh-row">
        <Select label={t('SSH host')} value={hostId} isDisabled={busy || !hosts?.length}
          placeholder={hosts === undefined ? t('Loading SSH hosts…') : hosts.length ? t('Choose an SSH host') : t('No saved SSH hosts yet')}
          options={(hosts ?? []).map(each => ({value: each.id, label: hostLabel(each)}))} onChange={setHostId} />
        <button type="button" className="kit-button kit-button--secondary" onClick={() => setAddingHost(true)}>
          <Plus size={14} strokeWidth={1.75} aria-hidden />{t('Add host')}
        </button>
      </div>
      {probe.state === 'loading' ? (
        <div className="ssh-location__status" role="status"><Spinner />{t('Connecting to {1}…', host?.name ?? '')}</div>
      ) : probe.state === 'failed' ? (
        <Failure title={t('Couldn’t connect to {1}', host?.name ?? '')} message={probe.message} onRetry={() => void test()} />
      ) : probe.state === 'done' ? (
        <div className="ssh-location__status" role="status">
          <i className="ssh-location__dot" aria-hidden />
          {[t('Connected'), [probe.value.os, probe.value.arch].filter(Boolean).join(' '), t('{1} ms', probe.value.latencyMs)].filter(Boolean).join(' · ')}
        </div>
      ) : null}
      {probe.state === 'done' && (
        <div className="ssh-location__browser">
          <div className="ssh-location__path">
            <button type="button" className="kit-button kit-button--ghost kit-button--icon-sm" aria-label={t('Enclosing folder')}
              disabled={!current?.parent || listing.state === 'loading'} onClick={() => current?.parent && void open(current.parent)}>
              <ArrowUp size={16} strokeWidth={1.75} aria-hidden />
            </button>
            <input className="kit-input" dir="ltr" spellCheck={false} aria-label={t('Folder on {1}', host?.name ?? '')} placeholder="~/code/project"
              value={typed} onChange={event => setTyped(event.target.value)} onKeyDown={goTo} />
          </div>
          {listing.state === 'loading' ? (
            <ul className="ssh-location__folders" aria-busy="true" aria-label={t('Loading folders')}>
              {[64, 48, 72, 56].map((width, index) => <li key={index} className="ssh-location__folder"><Skeleton width={16} height={16} /><Skeleton width={`${width}%`} height={12} /></li>)}
            </ul>
          ) : listing.state === 'failed' ? (
            <Failure title={t('Couldn’t open that folder')} message={listing.message} onRetry={() => void open(typed.trim() || undefined)} />
          ) : current && current.folders.length ? (
            <ul className="ssh-location__folders" aria-label={t('Folders in {1}', current.path)}>
              {current.folders.map(folder => (
                <li key={folder.name}>
                  <button type="button" className="ssh-location__folder" onClick={() => void open(`${current.path === '/' ? '' : current.path}/${folder.name}`)}>
                    {folder.git ? <GitBranch size={16} strokeWidth={1.75} aria-label={t('Git repository')} /> : <Folder size={16} strokeWidth={1.75} aria-hidden />}
                    <span>{folder.name}</span>
                  </button>
                </li>
              ))}
            </ul>
          ) : current ? <p className="ssh-location__empty">{t('No folders in here. The Project can still use this one.')}</p> : null}
        </div>
      )}
      {addingHost && (
        <SshHostDialog env={env} configHosts={configHosts} onClose={() => setAddingHost(false)}
          onSaved={saved => {
            setHosts(list => [...(list ?? []).filter(each => each.id !== saved.id), saved]);
            setHostId(saved.id);
          }} />
      )}
    </fieldset>
  );
}
