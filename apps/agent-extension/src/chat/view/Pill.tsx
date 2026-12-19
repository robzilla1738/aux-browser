import './pill.css';
import {Box, FileText, FolderOpen, GitMerge, GitPullRequest, GitPullRequestClosed, GitPullRequestDraft, Globe, MessageSquare, Puzzle, SquareSlash, X} from 'lucide-react';
import {lazy, Suspense, useState} from 'react';
import type {Attachment} from '../messages.ts';
import {tabIconOf} from '../../platform/favicon.ts';
import {isWebAddress} from '../../platform/link-open.ts';
import {useLinkOpen} from './WebLink.tsx';
import {hasLogo, ProviderLogo} from '../../kit/ProviderLogo.tsx';
import {t} from '../../strings/t.ts';

const SkillGlyph = lazy(() => import('../../kit/SkillGlyph.tsx').then(module => ({default: module.SkillGlyph})));
const builtinFolder = (skill: {path: string; creator?: string | undefined}) =>
  skill.creator === 'builtin' || skill.path.startsWith('builtin/') ? skill.path.replace(/^builtin\//, '').split('/')[0]! : undefined;

const text = (value: unknown): string | undefined => (typeof value === 'string' && value ? value : undefined);

function Favicon({tab}: {tab: {url?: string | undefined; faviconUrl?: string | undefined}}) {
  const picture = tabIconOf(tab);
  const [failed, setFailed] = useState<string>();
  if (!picture || picture === failed) return <Globe size={13} strokeWidth={1.75} aria-hidden />;
  return <img className="aux-pill__favicon" src={picture} alt="" onError={() => setFailed(picture)} />;
}

const PULL_REQUEST_ICONS = {open: GitPullRequest, draft: GitPullRequestDraft, merged: GitMerge, closed: GitPullRequestClosed};

/** A pull request's glyph for its state, in the ink around it: open, draft, merged or closed. */
export function PullRequestIcon({state, size}: {state: unknown; size: number}) {
  const Icon = PULL_REQUEST_ICONS[state as keyof typeof PULL_REQUEST_ICONS] ?? GitPullRequest;
  return <Icon size={size} strokeWidth={1.75} aria-hidden />;
}

function PillIcon({item}: {item: Attachment}) {
  if (item.type === 'tab') return <Favicon tab={{url: text(item.url), faviconUrl: text(item.faviconUrl)}} />;
  if (item.type === 'model') {
    const provider = text(item.provider);
    return provider && hasLogo(provider) ? <ProviderLogo provider={provider} size={13} isPlain /> : <Box size={13} strokeWidth={1.75} aria-hidden />;
  }
  if (item.type === 'chat') return <MessageSquare size={13} strokeWidth={1.75} aria-hidden />;
  if (item.type === 'file') return <FileText size={13} strokeWidth={1.75} aria-hidden />;
  if (item.type === 'directory') return <FolderOpen size={13} strokeWidth={1.75} aria-hidden />;
  if (item.type === 'command') return <SquareSlash size={13} strokeWidth={1.75} aria-hidden />;
  if (item.type === 'pull-request') return <PullRequestIcon state={item.state} size={13} />;
  const skill = {path: text(item.skillPath) ?? '', creator: text(item.creator)};
  if (builtinFolder(skill) === 'aux') return <span className="aux-pill__aux-mark" aria-hidden />;
  return (
    <Suspense fallback={<Puzzle size={13} strokeWidth={1.75} aria-hidden />}>
      <SkillGlyph skill={skill} size={13} markSize={12} />
    </Suspense>
  );
}

/** `onRemove` makes it the composer's: its icon turns into a remove button under the pointer. `opens`: on a sent message
 * a tab's or pull request's pill is a link to its page, opened as every link in a chat is, as its chip was before a mention
 * was its pill alone (6.2d); in the composer it does not open. A pull request shows its number and title, the whole title
 * under the pointer. */
export function Pill({item, onRemove, opens = false}: {item: Attachment; onRemove?: (() => void) | undefined; opens?: boolean}) {
  const isPullRequest = item.type === 'pull-request';
  const name = isPullRequest ? [`#${item.number}`, text(item.title)].filter(Boolean).join(' ') : text(item.name) ?? '';
  const url = opens && (item.type === 'tab' || isPullRequest) ? text(item.url) : undefined;
  const link = useLinkOpen(url);
  const face = (
    <>
      <span className="aux-pill__icon">
        <PillIcon item={item} />
      </span>
      {onRemove ? (
        <button type="button" className="aux-pill__remove" aria-label={t('Remove {1}', name)} tabIndex={-1} onMouseDown={event => event.preventDefault()} onClick={onRemove}>
          <X size={11} strokeWidth={2} aria-hidden />
        </button>
      ) : null}
      {isPullRequest ? (
        <span className="aux-pill__name">
          <span className="aux-pill__number">#{String(item.number)}</span>
          {text(item.title) ? ` ${text(item.title)}` : null}
        </span>
      ) : (
        <span className="aux-pill__name">{name}</span>
      )}
    </>
  );
  if (url && isWebAddress(url))
    return (
      <>
        <a className="aux-pill" data-kind={item.type} title={name} href={url} target="_blank" rel="noreferrer" {...link.on}>
          {face}
        </a>
        {link.menu}
      </>
    );
  return (
    <span className="aux-pill" data-kind={item.type} title={name}>
      {face}
    </span>
  );
}
