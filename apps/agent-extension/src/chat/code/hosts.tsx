// The code host a chat's repository is on: GitHub as the card has always read it, GitLab and
// Bitbucket from the daemon's `codeHost`. Each is named by its own mark, drawn as the model picker draws a plain mark (true
// proportions, in the text colour, no plate), and GitLab's are merge requests.
import {Check, CircleDot, Clock, ExternalLink, Eye, X} from 'lucide-react';
import type {ReactNode} from 'react';
import {siBitbucket, siGithub, siGitlab} from 'simple-icons';
import {t} from '../../strings/t.ts';
import {CHECK_WORDS, PR_WORDS, type CodeStatus, type PullRequest} from './code.ts';
import {useCode, type CodeApi} from './data.ts';
import {PrChecksPopover} from './PrChecksPopover.tsx';

export type HostKind = 'github' | 'gitlab' | 'bitbucket';
export type HostRef = {kind: HostKind; host: string; path: string; url?: string};
export type CodeHostReply = {host: HostRef | null; ready: boolean; pr: PullRequest | null; failure?: string | null; watching: boolean};

const MARKS: Record<HostKind, {path: string; title: string}> = {github: siGithub, gitlab: siGitlab, bitbucket: siBitbucket};
export const HOST_NAMES: Record<HostKind, string> = {github: 'GitHub', gitlab: 'GitLab', bitbucket: 'Bitbucket'};

/** The host's own mark (simple-icons, CC0) in the current colour. */
export function HostMark({kind, size = 14}: {kind: HostKind; size?: number}) {
  return (
    <svg className="code-host-mark" viewBox="0 0 24 24" width={size} height={size} fill="currentColor" role="img" aria-label={HOST_NAMES[kind]}>
      <path d={MARKS[kind].path} />
    </svg>
  );
}

/** A request on the host, in its own words: GitLab's merge requests are `!12`, everyone else's pull requests `#12`. */
export const requestWords = (kind: HostKind) => kind === 'gitlab'
  ? {name: t('Merge request'), short: (number: number) => t('MR !{1}', number), open: t('Open merge request'), review: t('Review merge request'),
    watch: t('Watch merge request'), unwatch: t('Stop watching this merge request')}
  : {name: t('Pull request'), short: (number: number) => t('PR #{1}', number), open: t('Open pull request'), review: t('Review pull request'),
    watch: t('Watch pull request'), unwatch: t('Stop watching this pull request')};

/** The other hosts' answer, asked only where the status says the repository has a remote that isn't GitHub; read again
 * sooner while the request's checks run. */
export function useHostStatus(api: CodeApi, sessionId: string, status: CodeStatus | undefined, isEnabled: boolean): CodeHostReply | undefined {
  const isOther = !!status?.repo && !status.github && !!status.remote;
  return useCode<CodeHostReply>(api, sessionId, 'codeHost', {}, {enabled: isEnabled && isOther, staleTime: 30_000,
    poll: ({data}) => (data?.pr?.checks === 'pending' ? 15_000 : 60_000)}).data;
}

/** The status the card's one git action is decided on: on GitLab or Bitbucket with Aux able to reach it, a request
 * can be opened there as on GitHub, and the branch's own request is the one the decider knows. */
export function withCodeHost(status: CodeStatus | undefined, reply: CodeHostReply | undefined): CodeStatus | undefined {
  if (!status || !reply?.host || reply.host.kind === 'github' || !reply.ready) return status;
  return {...status, github: true, gh: true, pr: reply.pr};
}

/** The card head's mark of where the branch's request lives, and the request itself when there is one. */
export function HostRequestChip({kind, pr, onOpen}: {kind: HostKind; pr: PullRequest; onOpen(): void}) {
  const words = requestWords(kind), checks = pr.checks ? CHECK_WORDS[pr.checks] : undefined;
  const label = [HOST_NAMES[kind], words.short(pr.number), PR_WORDS[pr.state], checks].filter(Boolean).join(' · ');
  const props = {className: 'kit-button kit-button--ghost kit-button--xs code-host-chip', title: pr.title ?? label, 'aria-label': label};
  const CheckIcon = pr.checks ? {passing: Check, failing: X, pending: Clock}[pr.checks] : null;
  const content = <>
    <HostMark kind={kind} />
    <span className="code-tabular">{kind === 'gitlab' ? `!${pr.number}` : `#${pr.number}`}</span>
    {CheckIcon ? <CheckIcon size={12} strokeWidth={1.75} aria-hidden /> : null}
  </>;
  if (kind === 'github') return <PrChecksPopover number={pr.number} title={pr.title} url={pr.url} state={pr.state}
    checksSummary={pr.checks} trigger={trigger => <button {...props} {...trigger}>{content}</button>} />;
  return <button type="button" {...props} onClick={onOpen}>{content}</button>;
}

type MenuRow = (props: {children: ReactNode; disabled?: boolean; onClick(): void}) => ReactNode;

/** The git menu's rows for a request on GitLab or Bitbucket: open it, watch it, and the host's issues. `Row` is the
 * menu's own item. */
export function HostMenuRows({reply, Row, isBusy, onOpen, onWatch, onIssues}: {
  reply: CodeHostReply; Row: MenuRow; isBusy: boolean; onOpen(url: string): void; onWatch(watch: boolean): void; onIssues(): void;
}) {
  const {host, pr} = reply;
  if (!host || host.kind === 'github') return null;
  const words = requestWords(host.kind), isOpen = pr?.state === 'open' || pr?.state === 'draft';
  const checks = pr?.checks ? CHECK_WORDS[pr.checks] : undefined;
  return (
    <>
      {pr ? (
        <Row onClick={() => onOpen(pr.url)}>
          <HostMark kind={host.kind} />
          <span>{words.short(pr.number)}</span>
          {PR_WORDS[pr.state] ? <span className="code-muted">{PR_WORDS[pr.state]}</span> : null}
          {checks ? <span className="code-dot" data-checks={pr.checks} role="img" aria-label={checks} title={checks} /> : null}
          <ExternalLink className="code-muted" size={12} strokeWidth={2} aria-hidden />
        </Row>
      ) : null}
      {pr && isOpen ? (
        <Row disabled={isBusy} onClick={() => onWatch(!reply.watching)}>
          <Eye size={14} strokeWidth={2} aria-hidden />
          {reply.watching ? words.unwatch : words.watch}
        </Row>
      ) : null}
      {reply.ready ? <Row onClick={onIssues}><CircleDot size={14} strokeWidth={2} aria-hidden />{t('Issues')}</Row> : null}
    </>
  );
}
