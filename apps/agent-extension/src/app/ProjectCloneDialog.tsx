import {chatStorageKey} from '../platform/document-space.ts';
import {githubProjectLink} from '../chat/code/github-task.ts';
import {useEffect, useRef, useState} from 'react';
import {Dialog, DialogError, Spinner} from '../settings/kit/Kit.tsx';
import {messageOf} from '../settings/toasts.ts';
import {sha256, t} from '../strings/t.ts';
import type {AppEnv} from './env.ts';

type Plan = {
  id: string;
  remote: string;
  name: string;
  destination: string;
  target: {kind: 'branch' | 'tag' | 'commit' | 'pull'; name: string; commit: string; file?: string};
};
type Result = {phase: 'complete'; projectId: string} | {phase: 'cancelled'};

const read = (key: string) => { try { return localStorage.getItem(key) ?? ''; } catch { return ''; } };
const write = (key: string, value: string) => { try { if (value) localStorage.setItem(key, value); else localStorage.removeItem(key); } catch {} };

function targetName(target: Plan['target']) {
  if (target.kind === 'pull') return t('Pull request #{1} head', target.name);
  if (target.kind === 'branch') return t('Branch {1}', target.name);
  if (target.kind === 'tag') return t('Tag {1}', target.name);
  return t('Commit {1}', target.commit.slice(0, 8));
}

export function ProjectCloneDialog({env, source, onClose}: {env: AppEnv; source?: string; onClose(): void}) {
  const key = chatStorageKey(`aux.project-clone-draft.v1:${env.accountId}:${source ? sha256(source) : 'new'}`);
  const [url, setURL] = useState(source ?? '');
  const [text, setText] = useState(() => read(key));
  const draft = useRef(text);
  const [plan, setPlan] = useState<Plan>();
  const [busy, setBusy] = useState<'plan' | 'clone' | 'cancel'>();
  const [failure, setFailure] = useState('');
  const [notice, setNotice] = useState('');
  const sequence = useRef(0);
  const accountId = Number(env.accountId);
  useEffect(() => () => {sequence.current++;}, []);

  function changeDraft(value: string) {
    draft.current = value;
    setText(value);
    write(key, value);
  }

  async function inspect() {
    const clean = githubProjectLink(url.trim());
    if (!clean) return setFailure(t('Paste a GitHub repository, branch, file, or pull request link.'));
    const request = ++sequence.current;
    setPlan(undefined);
    setBusy('plan');
    setFailure('');
    setNotice('');
    try {
      const result = await env.daemon.query('projects.planGitHubClone', {accountId, url: clean}) as Plan;
      if (request === sequence.current) setPlan(result);
    } catch (error) {
      if (request === sequence.current) setFailure(messageOf(error) || t('Could not inspect this repository.'));
    } finally {
      if (request === sequence.current) setBusy(undefined);
    }
  }

  async function clone(ready: Plan) {
    const request = ++sequence.current;
    setBusy('clone');
    setFailure('');
    setNotice('');
    try {
      const result = await env.daemon.mutate('projects.cloneGitHub', {accountId, planId: ready.id}) as Result;
      if (request !== sequence.current) return;
      if (result.phase === 'cancelled') {
        setNotice(t('Clone cancelled. Your draft is still here.'));
        return;
      }
      if (!env.openClonedProject) {
        env.navigate(`/u/${env.accountId}/projects/${encodeURIComponent(result.projectId)}`, 'replace');
        return;
      }
      if (!env.openClonedProject(result.projectId, draft.current)) {
        setFailure(t('Could not save this prompt.'));
        return;
      }
      if (read(key) === draft.current) write(key, '');
    } catch (error) {
      if (request === sequence.current) setFailure(messageOf(error) || t('Could not clone this repository.'));
    } finally {
      if (request === sequence.current) setBusy(undefined);
    }
  }

  async function cancel(ready: Plan) {
    const request = sequence.current;
    setBusy('cancel');
    try { await env.daemon.mutate('projects.cancelGitHubClone', {accountId, planId: ready.id}); }
    catch (error) {
      if (request === sequence.current) { setFailure(messageOf(error) || t('Could not stop cloning.')); setBusy('clone'); }
    }
  }

  return (
    <Dialog title={t('Clone a GitHub repository')} isOpen width={560} canDismiss={!busy} onClose={onClose}
      footer={<>
        <button type="button" className="kit-button kit-button--secondary" disabled={busy === 'plan' || busy === 'cancel'}
          onClick={() => busy === 'clone' && plan ? void cancel(plan) : onClose()}>
          {busy === 'clone' || busy === 'cancel' ? t('Cancel clone') : t('Cancel')}
        </button>
        <button type="button" className="kit-button kit-button--default" disabled={!!busy || !url.trim()}
          onClick={() => plan ? void clone(plan) : void inspect()}>
          {busy ? <Spinner /> : null}
          {busy === 'clone' || busy === 'cancel' ? t('Cloning repository…') : plan ? t('Clone repository') : t('Review checkout')}
        </button>
      </>}>
      <div className="settings-form app-project-clone">
        <label className="settings-field">
          <span>{t('GitHub link')}</span>
          <input className="kit-input" type="url" value={url} disabled={!!busy} placeholder="https://github.com/owner/repository" maxLength={2048} autoFocus
            onChange={event => {setURL(event.target.value); setPlan(undefined); setNotice(''); setFailure('');}}
            onKeyDown={event => {if (event.key === 'Enter' && !busy && !plan && url.trim()) void inspect();}} />
        </label>
        {plan ? <dl className="app-project-clone__target">
          <dt>{t('Remote')}</dt><dd title={plan.remote}>{plan.remote}</dd>
          <dt>{t('Checkout')}</dt><dd title={plan.target.commit}>{targetName(plan.target)}{plan.target.kind === 'commit' ? '' : ` · ${plan.target.commit.slice(0, 8)}`}</dd>
          {plan.target.file ? <><dt>{t('Linked path')}</dt><dd title={plan.target.file}>{plan.target.file}</dd></> : null}
          <dt>{t('Destination')}</dt><dd title={plan.destination}>{plan.destination}</dd>
        </dl> : null}
        {plan && failure ? <button type="button" className="kit-button kit-button--ghost kit-button--sm" onClick={() => void inspect()} disabled={!!busy}>
          {t('Review checkout')}
        </button> : null}
        <label className="settings-field">
          <span>{t('First message draft')}</span>
          <textarea className="kit-input settings-textarea" rows={4} value={text} maxLength={32_000} onChange={event => changeDraft(event.target.value)} />
        </label>
        {notice ? <p className="code-muted" role="status">{notice}</p> : null}
        <DialogError message={failure} />
      </div>
    </Dialog>
  );
}
