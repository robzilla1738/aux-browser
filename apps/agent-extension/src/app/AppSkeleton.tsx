// Startup, route imports and the first data read share the same page geometry.
import {Skeleton} from '../settings/kit/Kit.tsx';
import {t} from '../strings/t.ts';
import {ChatSkeleton, ComposerSkeleton} from './ChatSkeleton.tsx';
import type {routeOf} from './chat-row.ts';
import './chats.css';
import './cockpit.css';
import './github-inbox.css';
import '../chat/compare/compare.css';

export function ChatRows({days = false}: {days?: boolean}) {
  const rows = [44, 30, 52, 36, 48, 28].map((width, row) => (
    <div key={row} className="app-chat app-chat--skeleton">
      <span className="app-chat__link">
        <span className="app-chat__label"><Skeleton width={`${width}%`} height={13} /></span>
        <Skeleton width={row < 3 ? 76 : 60} height={11} />
      </span>
    </div>
  ));
  return <div className="app-list" role="status" aria-label={t('Loading…')}>
    {days ? <section><div className="app-day"><Skeleton width={40} height={10} /></div>{rows}</section> : rows}
  </div>;
}

export function ProjectTiles() {
  return <div className="app-tiles" aria-hidden>
    {[46, 58, 32].map(width => <span className="app-tile" key={width}>
      <Skeleton width={18} height={16} /><Skeleton width={`${width}%`} height={12} />
    </span>)}
  </div>;
}

export function ProjectRows() {
  return <section className="app-group" role="status" aria-label={t('Loading…')}>
    {[34, 48, 28].map(width => <div key={width} className="app-project">
      <span className="app-project__skeleton">
        <Skeleton width={20} height={18} radius="var(--aux-radius-sm)" />
        <Skeleton width={`${width}%`} height={13} />
        <Skeleton width={56} height={11} />
      </span>
    </div>)}
  </section>;
}

function Tabs() {
  return <div className="app-tabs app-loading-tabs" aria-hidden>
    {[35, 48, 56, 68].map(width => <Skeleton key={width} width={width} height={11} />)}
  </div>;
}

export function ProjectSkeleton() {
  return <>
    <div className="app-bar" aria-hidden><Skeleton width={160} height={13} /><Skeleton width={16} height={16} /></div>
    <div className="app-column">
      <div className="app-name"><Skeleton width={36} height={36} /><Skeleton width="39%" height={24} /></div>
      <ComposerSkeleton />
      <Tabs />
      <ChatRows />
    </div>
  </>;
}

export function InboxRows() {
  return <div className="app-inbox-project" role="status" aria-label={t('Loading…')}>
    <div className="app-inbox-project__heading"><Skeleton width="26%" height={16} /></div>
    <div className="app-group">
      {[47, 64, 38].map(width => <div className="app-inbox-row" key={width}>
        <Skeleton width={18} height={18} />
        <span className="app-chat__label"><Skeleton width={`${width}%`} height={13} /><Skeleton width="27%" height={10} /></span>
        <Skeleton width={72} height={12} />
      </div>)}
    </div>
  </div>;
}

export function InboxSkeleton() {
  return <>
    <div className="app-inbox-heading"><h1 className="app-title">{t('GitHub inbox')}</h1><Skeleton width={112} height={14} /></div>
    <Tabs />
    <InboxRows />
  </>;
}

export function CockpitPanes({columns}: {columns?: number}) {
  return <div className="app-cockpit__grid app-loading-grid" data-cols={columns} role="status" aria-label={t('Loading…')}>
    {[52, 66].map(width => <div key={width} className="app-cockpit-pane">
      <div className="app-cockpit-pane__header">
        <Skeleton width={`${width}%`} height={14} /><Skeleton width={28} height={28} />
        <Skeleton width="36%" height={14} />
      </div>
      <div className="app-cockpit-pane__body"><TurnLines /></div>
    </div>)}
  </div>;
}

export function TurnLines() {
  return <div className="app-cockpit-turns" aria-hidden>
    {[22, 62, 34, 87, 58].map(width => <Skeleton key={width} width={`${width}%`} height={12} />)}
  </div>;
}

export function AppSkeleton({page}: {page: NonNullable<ReturnType<typeof routeOf>>['page']}) {
  switch (page) {
    case 'terminal':
      return <div className="app-terminal-loading" role="status" aria-label={t('Loading…')}>
        <div><Skeleton width={92} height={12} /><Skeleton width={116} height={16} /></div>
        <Skeleton width="min(48%, 240px)" height={14} />
      </div>;
    case 'new':
    case 'chat':
      return <ChatSkeleton isNew={page === 'new'} />;
    case 'chats':
      return <div className="app-chats">
        <ComposerSkeleton />
        <div className="app-chats__heading"><h2>{t('Projects')}</h2><Skeleton width="22%" height={12} /></div>
        <ProjectTiles />
        <div className="app-filters"><Skeleton width="26%" height={12} /><Skeleton width="16%" height={14} /></div>
        <ChatRows days />
      </div>;
    case 'projects':
      return <div className="app-column app-projects">
        <div className="app-projects__heading"><h1 className="app-title">{t('Projects')}</h1><Skeleton width="46%" height={14} /></div>
        <ProjectRows />
      </div>;
    case 'project':
      return <ProjectSkeleton />;
    case 'github-inbox':
      return <div className="app-column app-inbox"><div className="app-crumbs"><Skeleton width={160} height={13} /></div><InboxSkeleton /></div>;
    case 'cockpit':
      return <div className="app-cockpit-page">
        <div className="app-crumbs"><Skeleton width={180} height={13} /></div>
        <div className="app-cockpit"><h1 className="app-title">{t('Worktree cockpit')}</h1><CockpitPanes /></div>
      </div>;
    case 'compare':
      return <div className="compare"><header className="compare__header"><Skeleton width="32%" height={14} /></header>
        <div className="compare__columns">{[0, 1].map(column => <div className="compare-column" key={column}>
          <div className="compare-column__head"><Skeleton width="42%" height={14} /></div>
        </div>)}</div>
      </div>;
    default:
      return <div className="app-column" role="status" aria-label={t('Loading…')}><Skeleton width="30%" height={24} /><TurnLines /></div>;
  }
}
