import {ExternalLink, GitPullRequest, X} from 'lucide-react';
import {useEffect, useRef, useState, type FormEvent} from 'react';
import type {GitHubDraft} from '../chat/code/github-task.ts';
import {githubTaskUrl} from '../chat/code/github-task.ts';
import {Dialog} from '../settings/kit/Kit.tsx';
import {messageOf} from '../settings/toasts.ts';
import {t} from '../strings/t.ts';
import type {AppEnv, ChatRowEnv} from './env.ts';

type Link = {owner: string; repository: string; repositoryId: string; pullRequestId: string; number: number; url: string; title: string};
export type RelatedChat = {id: string; title: string; projectId: string | null; archived: boolean};
type Links = {links: Link[]; olderUrl?: string};

export function PullRequestLinks({env, sessionId, close}: {env: ChatRowEnv; sessionId: string; close(): void}) {
  const [links, setLinks] = useState<Link[]>();
  const [address, setAddress] = useState('');
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string>();
  const accountId = Number(env.accountId);
  useEffect(() => {
    let active = true;
    void env.daemon.query('code.pullRequestLinks', {accountId, sessionId}).then(result => {
      if (!active) return;
      const found = result as Links;
      setLinks(found.links);
      if (found.olderUrl) setAddress(current => current || found.olderUrl!);
    }, failure => {
      if (active) setError(messageOf(failure));
    });
    return () => { active = false; };
  }, [accountId, sessionId]);
  const mutate = async (link?: Link) => {
    setError(undefined);
    setPending(true);
    try {
      const procedure = link ? 'code.unlinkPullRequest' : 'code.linkPullRequest';
      const input = link ? {repositoryId: link.repositoryId, pullRequestId: link.pullRequestId} : {url: address.trim()};
      const next = await env.daemon.mutate(procedure, {accountId, sessionId, commandId: crypto.randomUUID(), ...input}) as Links;
      setLinks(next.links);
      if (!link) setAddress('');
    } catch (error) {
      setError(messageOf(error));
    } finally {
      setPending(false);
    }
  };
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!pending && githubTaskUrl(address.trim())?.pullRequest) void mutate();
  };
  return (
    <Dialog title={t('Linked pull requests')} isOpen canDismiss={!pending} onClose={close} error={error} width={570}
      footer={<button type="button" className="kit-button kit-button--secondary" disabled={pending} onClick={close}>{t('Done')}</button>}>
      <div className="app-pr-links">
        {links === undefined && !error ? <p>{t('Loading…')}</p> : null}
        {links?.length === 0 ? <p>{t('No linked pull requests')}</p> : null}
        {links?.map(link => {
          const label = `${link.owner}/${link.repository} #${link.number}`;
          return (
            <div className="app-pr-links__row" key={link.pullRequestId}>
              <a className="app-pr-links__target" href={link.url} target="_blank" rel="noreferrer">
                <GitPullRequest size={16} strokeWidth={1.75} aria-hidden />
                <span className="app-pr-links__caption">
                  {link.title || label}{link.title ? <small>{label}</small> : null}
                </span>
                <ExternalLink size={14} aria-hidden />
              </a>
              <button className="kit-button kit-button--ghost kit-button--icon-sm" type="button" disabled={pending}
                title={t('Unlink pull request {1}', label)} aria-label={t('Unlink pull request {1}', label)} onClick={() => void mutate(link)}>
                <X size={16} aria-hidden />
              </button>
            </div>
          );
        })}
        <form className="app-pr-links__row" onSubmit={submit}>
          <label className="app-pr-links__input">
            <span>{t('GitHub pull request link')}</span>
            <input className="kit-input" type="url" value={address} onChange={event => setAddress(event.target.value)}
              disabled={pending} placeholder="https://github.com/…/pull/…" />
          </label>
          <button className="kit-button kit-button--default" type="submit" disabled={pending || !githubTaskUrl(address.trim())?.pullRequest}>
            {t('Link pull request')}
          </button>
        </form>
      </div>
    </Dialog>
  );
}

export function RelatedChatsDialog({env, label, chats, projects, onClose, hasDraft = false}: {
  env: AppEnv; label: string; chats: RelatedChat[]; projects?: readonly {id: string; name: string}[] | undefined; onClose(): void; hasDraft?: boolean;
}) {
  return (
    <Dialog title={t('Related chats for {1}', label)} isOpen onClose={onClose} width={490}
      footer={<button type="button" className="kit-button kit-button--default" onClick={onClose}>{hasDraft ? t('New chat') : t('Done')}</button>}>
      <div className="app-pr-links">
        {chats.map(chat => {
          const project = projects?.find(project => project.id === chat.projectId)?.name ?? chat.projectId;
          return (
            <button type="button" className="kit-button kit-button--outline app-pr-links__row" key={chat.id} onClick={() => env.openChat(chat.id)}>
              <span className="app-pr-links__caption">
                {chat.title || t('Untitled chat')}{project ? <small>{project}</small> : null}
              </span>
              {chat.archived ? <small>{t('Archived')}</small> : null}
            </button>
          );
        })}
      </div>
    </Dialog>
  );
}

export function RelatedGitHubChats({env, draft, projectId, projects, untouched}: {env: AppEnv; draft: GitHubDraft; projectId: string | null;
  projects?: readonly {id: string; name: string}[]; untouched(): boolean}) {
  const [related, setRelated] = useState<RelatedChat[]>([]);
  const [show, setShow] = useState(false);
  const offered = useRef(false);
  useEffect(() => {
    let active = true;
    void env.daemon.query('code.relatedPullRequestChats', {accountId: Number(env.accountId), url: draft.url, ...(projectId ? {projectId} : {})})
      .then(result => {
        if (!active) return;
        const next = result as RelatedChat[];
        setRelated(next);
        if (next.length && !offered.current && untouched()) {
          offered.current = true;
          setShow(true);
        }
      }, () => {});
    return () => { active = false; };
  }, [draft.id, projectId]);
  if (related.length === 0) return null;
  return (
    <>
      <button type="button" className="kit-button kit-button--ghost kit-button--sm app-pr-links__related" onClick={() => setShow(true)}>{t('Related chats')}</button>
      {show ? <RelatedChatsDialog env={env} label={draft.label} chats={related} projects={projects} onClose={() => setShow(false)} hasDraft /> : null}
    </>
  );
}
