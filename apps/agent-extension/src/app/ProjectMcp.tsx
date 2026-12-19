// Project › Personalize › MCP servers: which of the person's servers this Project's chats get. Every
// enabled server is on until the Project leaves it out, so a server added later is on too; a chat may still choose its own
// from the composer's + menu.
import {useEffect, useState} from 'react';
import {Failed, Skeleton, Spinner} from '../settings/kit/Kit.tsx';
import {messageOf} from '../settings/toasts.ts';
import {t} from '../strings/t.ts';
import type {AppEnv} from './env.ts';

type Server = {name: string; on: boolean};
const offOf = (servers: readonly Server[]) => servers.filter(server => !server.on).map(server => server.name);

export function ProjectMcp({env, projectId, readOnly}: {env: AppEnv; projectId: string; readOnly: boolean}) {
  const [saved, setSaved] = useState<Server[] | 'failed'>();
  const [draft, setDraft] = useState<Server[]>();
  const [retry, setRetry] = useState(0);
  const [isSaving, setSaving] = useState(false);
  const [failure, setFailure] = useState('');
  const accountId = Number(env.accountId);
  useEffect(() => {
    let active = true;
    setSaved(undefined);
    void env.daemon.query('mcp.projectServers', {accountId, projectId}).then(reply => {
      if (!active) return;
      setSaved((reply as {servers: Server[]}).servers);
      setDraft(undefined);
    }, () => void (active && setSaved('failed')));
    return () => void (active = false);
  }, [env.daemon, accountId, projectId, retry]);
  const servers = draft ?? (Array.isArray(saved) ? saved : []);
  const isChanged = Array.isArray(saved) && JSON.stringify(offOf(servers)) !== JSON.stringify(offOf(saved));
  const save = async () => {
    setSaving(true);
    setFailure('');
    try {
      const reply = await env.daemon.mutate('mcp.setProjectServers', {accountId, projectId, off: offOf(servers)}) as {servers: Server[]};
      setSaved(reply.servers);
      setDraft(undefined);
    } catch (error) {
      setFailure(messageOf(error) || t('Could not save this Project’s MCP servers.'));
    } finally { setSaving(false); }
  };
  return (
    <section className="app-card" aria-label={t('MCP servers')}>
      <header>
        <strong>{t('MCP servers')}</strong>
        {!readOnly && Array.isArray(saved) && saved.length ? (
          <button type="button" className="kit-button kit-button--secondary kit-button--xs app-card__buttons" disabled={!isChanged || isSaving} onClick={() => void save()}>
            {isSaving ? <Spinner /> : null}{t('Save')}
          </button>
        ) : null}
      </header>
      <div className="app-card__body settings-form">
        {saved === 'failed' ? <Failed title={t('Couldn’t load Project MCP servers.')} onRetry={() => setRetry(count => count + 1)} />
          : saved === undefined ? <Skeleton width="60%" height={20} />
          : !saved.length ? <p className="app-muted">{t('No MCP servers are turned on. Add one in Settings › Skills & MCPs.')}</p>
          : (
            <fieldset className="settings-field" disabled={readOnly || isSaving}>
              <legend>{t('Servers this Project’s chats get')}</legend>
              <small>{t('A server you add later is on here too. A chat can choose its own from its + menu.')}</small>
              {servers.map(server => (
                <label className="settings-buttons" key={server.name}>
                  <input className="kit-checkbox" type="checkbox" checked={server.on} onChange={event => {
                    const on = event.currentTarget.checked;
                    setFailure('');
                    setDraft(servers.map(each => each.name === server.name ? {...each, on} : each));
                  }} />
                  {server.name}
                </label>
              ))}
            </fieldset>
          )}
        {failure ? <p role="alert">{failure}</p> : null}
      </div>
    </section>
  );
}
