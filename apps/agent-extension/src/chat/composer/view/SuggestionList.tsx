import {Code2, FileDiff, FileText, FolderOpen, GitCommitHorizontal, GitCompareArrows, Globe, MessageSquare, Network, Plug, Puzzle, Terminal, type LucideIcon} from 'lucide-react';
import {PullRequestIcon} from '../../view/Pill.tsx';
import type {PullRequestsState} from './use-pull-requests.ts';
import {lazy, Suspense, useEffect, useRef} from 'react';
import {ProviderLogo} from '../../../kit/ProviderLogo.tsx';
import {tabIconOf} from '../../../platform/favicon.ts';
import {t} from '../../../strings/t.ts';
import {grouped, type ContextMentionKind, type MenuItem} from '../menus.ts';

/** Each context row's icon (context-mentions.ts), and the rows that narrow the list to one kind. */
const CONTEXT_ICONS: Record<ContextMentionKind, LucideIcon> = {diff: GitCompareArrows, staged: FileDiff, commit: GitCommitHorizontal, symbol: Code2, console: Terminal, network: Network, 'mcp-resource': Plug};
const NARROWING_ICONS: Record<string, LucideIcon> = {'commits:': GitCommitHorizontal, 'symbols:': Code2, 'mcp:': Plug};
const iconOf = (item: MenuItem): LucideIcon | undefined =>
  item.contextMention ? CONTEXT_ICONS[item.contextMention.kind] : item.mcpPrompt ? Plug : item.narrows !== undefined ? NARROWING_ICONS[item.narrows] : undefined;

const SkillGlyph = lazy(() => import('../../../kit/SkillGlyph.tsx').then(module => ({default: module.SkillGlyph})));

/** Why `#` has no pull requests to offer, in one quiet line (6.2e). */
const PULL_REQUEST_REASONS = {
  'gh-missing': () => t('Install GitHub CLI to mention pull requests.'),
  'signed-out': () => t('Sign in to GitHub CLI to mention pull requests.'),
};

/** The `#` list before and besides its rows: skeleton rows while it is first read, or one line saying why it has none. */
function PullRequestStatus({state}: {state: PullRequestsState}) {
  if (state.status === 'loading')
    return (
      <div className="composer-suggestions__loading" role="status" aria-label={t('Loading pull requests')}>
        {[62, 78, 54].map(width => (
          <div key={width} className="composer-suggestions__skeleton" aria-hidden>
            <span />
            <span style={{width: `${width}%`}} />
          </div>
        ))}
      </div>
    );
  if (state.status === 'error')
    return (
      <p className="composer-suggestions__error" role="alert">
        <span className="composer-suggestions__why" title={state.error}>{t('Couldn’t load pull requests.')}</span>
        <button type="button" className="kit-button kit-button--ghost kit-button--xs" onMouseDown={event => event.preventDefault()} onClick={state.retry}>
          {t('Retry')}
        </button>
      </p>
    );
  const reason = state.reason === 'gh-missing' || state.reason === 'signed-out' ? PULL_REQUEST_REASONS[state.reason]() : t('No pull requests');
  return <p className="composer-suggestions__error" role="status">{reason}</p>;
}

export function SuggestionList({open, offered, selected, listError, pullRequestState, onChoose}: {open: {trigger: string} | undefined; offered: readonly MenuItem[]; selected: number; listError: string | undefined; pullRequestState?: PullRequestsState | undefined; onChoose(item: MenuItem): void}) {
  const list = useRef<HTMLDivElement>(null);
  // In braces: Chromium's scrollIntoView returns a promise, which React would take for the effect's cleanup.
  useEffect(() => {
    list.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({block: 'nearest'});
  }, [selected, offered.length]);
  return (
    <div ref={list} className="composer-suggestions" role="listbox" aria-label={open?.trigger === '/' ? t('Commands') : open?.trigger === '$' ? t('Skills') : open?.trigger === '#' ? t('Pull requests') : t('Mentions')}>
      {listError ? <p className="composer-suggestions__error">{listError}</p> : null}
      {pullRequestState && !offered.length ? <PullRequestStatus state={pullRequestState} /> : null}
      {grouped(offered).map(group => (
        <div key={group.group} role="group" aria-label={group.group}>
          <div className="kit-menu__label">{group.group}</div>
          {group.items.map(item => {
            const Icon = iconOf(item);
            return (
            <button key={item.id} type="button" role="option" aria-selected={item === offered[selected]} className="kit-menu__item kit-menu__item--small" onMouseDown={event => event.preventDefault()} onClick={() => onChoose(item)}>
              {item.space ? <FolderOpen size={16} strokeWidth={1.75} aria-hidden /> : item.tab && tabIconOf(item.tab) ? <img className="composer-suggestions__icon" src={tabIconOf(item.tab)} alt="" /> : item.tab ? <Globe size={16} strokeWidth={1.75} aria-hidden /> : null}
              {item.reference?.type === 'model' ? <ProviderLogo provider={item.reference.provider} size={20} /> : item.reference?.type === 'chat' ? <MessageSquare size={16} strokeWidth={1.75} aria-hidden /> : null}
              {item.workspacePath?.type === 'file' ? <FileText size={16} strokeWidth={1.75} aria-hidden /> : item.workspacePath?.type === 'directory' ? <FolderOpen size={16} strokeWidth={1.75} aria-hidden /> : null}
              {item.reference?.type === 'pull-request' ? (
                <>
                  <PullRequestIcon state={item.reference.state} size={16} />
                  <span className="composer-suggestions__number">#{item.reference.number}</span>
                </>
              ) : null}
              {Icon ? <Icon size={16} strokeWidth={1.75} aria-hidden /> : null}
              {item.skill ? <Suspense fallback={<Puzzle size={16} strokeWidth={1.75} aria-hidden />}><SkillGlyph skill={item.skill} size={16} markSize={14} /></Suspense> : null}
              <span className="composer-suggestions__name" title={item.reference?.type === 'pull-request' ? item.name : undefined}>{open?.trigger === '/' && !item.skill && !item.mcpPrompt ? `/${item.name}` : item.name}</span>
              {item.detail ? <span className={item.reference?.type === 'pull-request' ? 'composer-suggestions__detail composer-suggestions__detail--second' : 'composer-suggestions__detail'}>{item.detail}</span> : null}
            </button>
            );
          })}
        </div>
      ))}
    </div>
  );
}
