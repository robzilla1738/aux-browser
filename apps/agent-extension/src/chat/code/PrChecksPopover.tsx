import {Check, Clock, ExternalLink, Minus, X} from 'lucide-react';
import {useEffect, useId, useRef, useState, type ComponentPropsWithRef, type ReactNode} from 'react';
import {useMenuBounds} from '../../kit/use-menu-bounds.ts';
import {Skeleton} from '../../settings/kit/Kit.tsx';
import {t} from '../../strings/t.ts';
import {CHECK_WORDS, PR_WORDS, codeError, type PullRequest} from './code.ts';
import {attachToChat, focusMainComposer, useCodeHost} from './parts.tsx';

type CheckStatus = 'success' | 'failure' | 'pending' | 'cancelled' | 'action-required' | 'skipped' | 'neutral';
type CheckItem = {
  name: string; status: CheckStatus; url?: string | null; required?: boolean;
  runId?: number | string | null; jobId?: number | string | null; isActions: boolean; hasLog: boolean;
};
export type PrChecksReply = {
  number: number; title: string; url: string; headSha: string; state: 'failing' | 'pending' | 'passing' | null; checks: CheckItem[];
};
export type PrCheckLogReply = {number: number; check: string; status: string; url?: string | null; log: string; errors: string[]; truncated: boolean};

type RequestProps = {number: number; title?: string | undefined; url: string; state?: string | undefined; checksSummary?: PullRequest['checks']};
const checkStatus = {
  success: [Check, t('Passed')], failure: [X, t('Failed')], pending: [Clock, t('Pending')], cancelled: [X, t('Cancelled')],
  'action-required': [X, t('Action required')], skipped: [Minus, t('Skipped')], neutral: [Minus, t('Neutral')],
} as const;
const EXCERPT_LENGTH = 1600;
type LogAction = {pending: CheckItem | undefined; onSend(item: CheckItem): void};

function CheckRows({data, pending, onSend}: LogAction & {data: PrChecksReply | null | undefined}) {
  if (data === null) return <p className="code-pr-checks__notice" role="status">{t('Checks are unavailable here. View them on GitHub.')}</p>;
  if (!data) return <div className="code-pr-checks__loading" role="status" aria-label={t('Loading checks')}>
    <Skeleton width="75%" height={12} /><Skeleton width="55%" height={12} />
  </div>;
  if (!data.checks.length) return <p className="code-pr-checks__notice">{t('No checks reported for this pull request.')}</p>;
  return <ul className="code-pr-checks__list">{data.checks.map((item, index) => {
    const [Icon, status] = checkStatus[item.status];
    const canSend = item.status === 'failure' || item.status === 'cancelled' || item.status === 'action-required';
    return <li key={`${item.jobId ?? item.runId ?? ''}-${item.name}-${index}`} className="code-pr-checks__row">
      <Icon size={15} strokeWidth={1.75} aria-hidden data-status={item.status} />
      <div className="code-pr-checks__detail">
        <span className="code-pr-checks__name" title={item.name}>{item.name}</span>
        <span>{status}{item.required ? ` · ${t('Required')}` : ''}</span>
      </div>
      {canSend ? <button className="kit-button kit-button--outline kit-button--xs" type="button"
        disabled={Boolean(pending)} aria-busy={pending === item} onClick={() => onSend(item)}>{t('Send log to chat')}</button> : null}
      {item.url ? <a href={item.url} target="_blank" rel="noreferrer" className="kit-button kit-button--ghost kit-button--icon-xs"
        aria-label={t('Open check details for {1}', item.name)} title={t('Open check details for {1}', item.name)}>
        <ExternalLink size={14} strokeWidth={1.75} aria-hidden />
      </a> : null}
    </li>;
  })}</ul>;
}

function CheckList({number, title, url, state, checksSummary, pending, onSend}: RequestProps & LogAction) {
  const {api} = useCodeHost();
  const [data, setData] = useState<PrChecksReply | null>();
  useEffect(() => {
    let current = true;
    setData(undefined);
    void api.query<PrChecksReply>('prChecks', {number}).then(reply => {
      if (current) setData(Array.isArray(reply?.checks) ? reply : null);
    }, () => { if (current) setData(null); });
    return () => { current = false; };
  }, [api, number]);
  const stateWord = state === 'open' || state === 'draft' || state === 'closed' || state === 'merged' ? PR_WORDS[state] : undefined;
  const checks = data ? data.state : checksSummary;
  const summary = [stateWord, checks && CHECK_WORDS[checks]].filter(Boolean).join(' · ');
  return (
    <>
      <div className="code-pr-checks__head">
        <strong>{t('PR #{1} checks', number)}</strong>
        <a href={url} target="_blank" rel="noreferrer" className="kit-button kit-button--ghost kit-button--xs">
          {t('Open PR on GitHub')}<ExternalLink size={13} strokeWidth={1.75} aria-hidden />
        </a>
      </div>
      {data?.title || title ? <p className="code-pr-checks__title">{data?.title || title}</p> : null}
      {summary ? <p className="code-pr-checks__summary">{summary}</p> : null}
      <CheckRows data={data} pending={pending} onSend={onSend} />
    </>
  );
}

export function PrChecksPopover({trigger: renderTrigger, ...pr}: RequestProps & {trigger(props: ComponentPropsWithRef<'button'>): ReactNode}) {
  const id = useId();
  const [isOpen, setOpen] = useState(false);
  const {trigger, popup} = useMenuBounds(isOpen, 396, 440, 'below-end');
  const host = useCodeHost();
  const sending = useRef(false);
  const [pending, setPending] = useState<CheckItem>();
  const sendLog = async (item: CheckItem) => {
    const {api, chat, toast} = host;
    const {number, url} = pr;
    if (sending.current) return;
    sending.current = true;
    setPending(item);
    try {
      const result = await api.query<PrCheckLogReply>('prCheckLog', {number, check: item.name,
        ...(item.runId != null ? {runId: item.runId} : {}), ...(item.jobId != null ? {jobId: item.jobId} : {})});
      if (typeof result?.log !== 'string' || !Array.isArray(result.errors) || (!result.log && !result.errors.length)) {
        throw new Error(t('No log output is available for this check.'));
      }
      if (result.log.length > EXCERPT_LENGTH) {
        await attachToChat(chat, [new File([result.log], `pr-${number}-${item.name.replace(/[/\\:]/g, '-').slice(0, 80)}.log`, {type: 'text/plain'})]);
      }
      const errors = result.errors.slice(0, 5).map(line => line.slice(0, 400)).join('\n');
      chat.addDraft([
        t('Investigate the {1} CI check on PR #{2} ({3}).', item.name, number, url),
        errors && t('Reported errors:\n{1}', errors),
        result.log && t('Log excerpt:\n{1}', result.log.slice(-EXCERPT_LENGTH)),
        result.truncated && t('GitHub returned a truncated log.'),
      ].filter(Boolean).join('\n\n'));
      if (popup.current?.dataset.menuOpen === 'true') {
        popup.current.hidePopover();
        focusMainComposer();
      }
      toast('success', t('CI log added to the chat draft.'));
    } catch (error) {
      toast('error', t('Could not add the CI log to chat. {1}', codeError(error)));
    } finally {
      sending.current = false;
      setPending(undefined);
    }
  };
  return <>
    {renderTrigger({ref: trigger, type: 'button', popoverTarget: id, 'aria-controls': id, 'aria-expanded': isOpen, 'aria-haspopup': 'dialog'})}
    <div ref={popup} id={id} popover="auto" className="kit-menu code-pr-checks" role="dialog" data-menu-open={isOpen || undefined} aria-label={t('PR #{1} checks', pr.number)}
      onToggle={event => {
        if (event.newState === 'open' && document.activeElement === trigger.current) popup.current?.querySelector('a')?.focus();
      }}
      onBeforeToggle={event => {
        if (event.target !== event.currentTarget) return;
        const opening = event.newState === 'open';
        if (!opening && event.currentTarget.contains(document.activeElement)) trigger.current?.focus();
        setOpen(opening);
      }}>
      {isOpen ? <CheckList {...pr} pending={pending} onSend={sendLog} /> : null}
    </div>
  </>;
}
